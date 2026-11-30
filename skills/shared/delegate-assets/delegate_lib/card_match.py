"""The one card-match test shared by `progress` and the workstream.

Standard library only. `progress.py` adds the folder that holds this package to
`sys.path`, so this module must not import any other `delegate_lib` module.
"""
import re


def token_regex(pattern, case_insensitive=False):
    return re.compile(
        r"(?<![\w-])(?:%s)(?![\w-])" % pattern,
        re.IGNORECASE if case_insensitive else 0,
    )


def card_matches(card, subject):
    """A `match` is a literal substring; a card id is a whole token.

    An id with a hyphen (`D-03`) ignores case, so `app-desktop/d-03` marks it;
    an id without one (`S3`) stays case-sensitive, so prose such as `backup no
    s3` never marks it.
    """
    if "match" in card:
        values = card["match"]
        if isinstance(values, str):
            values = [values]
        lowered = subject.lower()
        return any(value.lower() in lowered for value in values)
    card_id = card["id"]
    return bool(token_regex(re.escape(card_id), "-" in card_id).search(subject))
