class Failure(Exception):
    """Only fixed, public descriptions cross the process boundary."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def require(condition):
    if not condition:
        raise Failure(-32602, "Invalid parameters")


def check(condition):
    if not condition:
        raise Failure(-32004, "State conflict")
