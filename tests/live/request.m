// The only process that handles the test key. No command exports it or accepts a URL.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <curl/curl.h>
#include <readpassphrase.h>
#include <unistd.h>

static NSDictionary *identity(void) {
    return @{(id)kSecClass: (id)kSecClassGenericPassword,
             (id)kSecAttrService: @"app.remna.live.deepseek",
             (id)kSecAttrAccount: @"deepseek-flash",
             (id)kSecAttrSynchronizable: @NO};
}

static int configure(BOOL clear) {
    if (!isatty(STDIN_FILENO)) return 2;
    if (clear) {
        OSStatus status = SecItemDelete((__bridge CFDictionaryRef)identity());
        if (status != errSecSuccess && status != errSecItemNotFound) return 2;
        puts("已清除本机测试密钥。需要撤销时请到 DeepSeek 平台操作。");
        return 0;
    }
    char input[1026] = {0};
    if (!readpassphrase("DeepSeek QA API Key (hidden): ", input, sizeof(input), RPP_REQUIRE_TTY))
        return 2;
    size_t length = strlen(input);
    BOOL valid = length > 0 && length <= 1024;
    for (size_t i = 0; i < length; ++i) valid &= input[i] > 32 && input[i] < 127;
    NSData *key = [NSData dataWithBytes:input length:length];
    memset_s(input, sizeof(input), 0, sizeof(input));
    if (!valid) return 2;
    NSMutableDictionary *entry = [identity() mutableCopy];
    entry[(id)kSecValueData] = key;
    OSStatus status = SecItemAdd((__bridge CFDictionaryRef)entry, NULL);
    if (status == errSecDuplicateItem)
        status = SecItemUpdate((__bridge CFDictionaryRef)identity(),
                               (__bridge CFDictionaryRef)@{(id)kSecValueData: key});
    if (status != errSecSuccess) return 2;
    return 0;
}

static NSString *credential(void) {
    // Don't prompt on unattended runs, including with the legacy macOS keychain.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    if (SecKeychainSetUserInteractionAllowed(false) != errSecSuccess) return nil;
    NSMutableDictionary *query = [identity() mutableCopy];
#pragma clang diagnostic pop
    query[(id)kSecReturnData] = @YES;
    CFTypeRef value = NULL;
    if (SecItemCopyMatching((__bridge CFDictionaryRef)query, &value) != errSecSuccess) return nil;
    return [[NSString alloc] initWithData:CFBridgingRelease(value) encoding:NSASCIIStringEncoding];
}

static int sendRequest(NSString *key) {
    NSData *raw = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
    if (!raw.length || raw.length > 512 * 1024) return 2;
    NSMutableDictionary *request = [NSJSONSerialization JSONObjectWithData:raw
        options:NSJSONReadingMutableContainers error:nil];
    if (![request isKindOfClass:NSMutableDictionary.class] ||
        ![request[@"model"] isEqual:@"deepseek-flash"] || ![request[@"stream"] isEqual:@YES]) return 2;
    request[@"max_tokens"] = @2048;
    request[@"thinking"] = @{@"type": @"disabled"};
    NSData *body = [NSJSONSerialization dataWithJSONObject:request options:0 error:nil];
    if (!body || curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) return 2;
    CURL *curl = curl_easy_init();
    if (!curl) return 2;
    struct curl_slist *headers = curl_slist_append(NULL, "Content-Type: application/json");
    headers = curl_slist_append(headers, "Accept: text/event-stream, application/json");
    headers = curl_slist_append(headers, [@"Authorization: Bearer " stringByAppendingString:key].UTF8String);
    if (!headers) return 2;
    // Preserve HTTP framing so the regular Python response reader can stream over a private pipe.
    setbuf(stdout, NULL);
    curl_easy_setopt(curl, CURLOPT_URL, "https://api.deepseek.com/chat/completions");
    curl_easy_setopt(curl, CURLOPT_PROXY, "");
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(curl, CURLOPT_HTTP_VERSION, CURL_HTTP_VERSION_1_1);
    curl_easy_setopt(curl, CURLOPT_HEADER, 1L);
    curl_easy_setopt(curl, CURLOPT_HTTP_TRANSFER_DECODING, 0L);
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
    curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, (long)body.length);
    curl_easy_setopt(curl, CURLOPT_POSTFIELDS, body.bytes);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, 45L);
    CURLcode result = curl_easy_perform(curl);
    curl_easy_cleanup(curl);
    curl_slist_free_all(headers);
    return result == CURLE_OK ? 0 : 1;
}

int main(int argc, char **argv) {
    @autoreleasepool {
        unsetenv("SSLKEYLOGFILE");
        if (argc != 2) return 2;
        if (!strcmp(argv[1], "setup") || !strcmp(argv[1], "clear")) {
            int status = configure(!strcmp(argv[1], "clear"));
            if (status) fputs("测试密钥操作失败，请检查输入和登录钥匙串权限。\n", stderr);
            return status;
        }
        BOOL check = !strcmp(argv[1], "check");
        if (!check && (strcmp(argv[1], "post") || isatty(STDOUT_FILENO))) return 2;
        NSString *key = credential();
        if (!key.length || [key rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound)
            return 2;
        return check ? 0 : sendRequest(key);
    }
}
