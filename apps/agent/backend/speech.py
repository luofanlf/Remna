"""Independent, authorized WebM transcription using the shared HTTP transport."""
from ai import ModelError
from ai.transport import Exchange

from .errors import Failure
from .inputs import new_id, text


async def transcribe(endpoint, audio):
    base, model, key = endpoint
    boundary = new_id()
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n{model}\r\n'
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="answer.webm"\r\n'
            'Content-Type: audio/webm\r\n\r\n').encode() + audio + f"\r\n--{boundary}--\r\n".encode()
    result = await Exchange().request(base + "/audio/transcriptions", key,
                                      "multipart/form-data; boundary=" + boundary, body)
    try:
        return text(result.get("text"), 20000)
    except Failure:
        raise ModelError() from None
