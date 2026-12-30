"""Fixed error categories. Never include service responses, arguments or credentials."""


class ModelError(Exception):
    def __init__(self, status=None, reason="invalid"):
        self.status = status
        self.reason = "http" if status is not None else reason
        super().__init__(self.reason)
