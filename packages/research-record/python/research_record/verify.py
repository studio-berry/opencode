"""An independent check of research-record@1 identities, written apart from the TypeScript package.

It recomputes a revision's id from its eight preimage fields, checks a quote against stored bytes, and computes a
skill digest. It shares no code with the TypeScript implementation; both are held to test/vectors/revisions.json.
"""

from .canonical_json import ALGORITHMS, algorithm_of, canonical_digest, hash_hex

__all__ = ['PREIMAGE_FIELDS', 'WRITERS', 'VerifyError', 'blob_digest', 'revision_id', 'verify_fragment', 'skill_digest']

PREIMAGE_FIELDS = ('projectId', 'kind', 'schema', 'objectId', 'parent', 'author', 'context', 'body')

# Which voices may write each kind. Kept apart from the TypeScript table on purpose, so the two can disagree visibly.
WRITERS = {
    'source': {'program'},
    'copy': {'program'},
    'representation': {'program'},
    'fragment': {'program'},
    'claim': {'agent', 'researcher'},
    'evidence': {'agent', 'researcher'},
    'judgment': {'agent'},
    'decision': {'researcher'},
    'protocol': {'agent', 'researcher'},
    'artifact': {'program'},
    'receipt': {'program'},
    'snapshot': {'program'},
}


class VerifyError(ValueError):
    """A refusal. `code` matches the ContractError code the TypeScript implementation reports."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _known(algorithm):
    """Refuses an algorithm outside the closed registry, as the TypeScript implementation does."""
    if type(algorithm) is not str or algorithm not in ALGORITHMS:
        raise VerifyError('digest-mismatch', repr(algorithm) + ' is not a hash algorithm a record uses')
    return algorithm


def blob_digest(data, algorithm='sha256'):
    """`<algorithm>:` and the hex hash (SHA-256 unless named) of raw bytes. A byte identity is never a JSON identity."""
    return hash_hex(data, _known(algorithm))


def revision_id(revision, algorithm='sha256'):
    """Check a revision's envelope and return the digest of its preimage: exactly the eight fields.

    The preimage is hashed with the algorithm its revisionId names, or with `algorithm` when it has none. This checks
    identity, kind, schema and voice. Body shapes are the TypeScript parser's job; here they only need to hash the same.
    """
    if type(revision) is not dict or set(revision) - {'revisionId'} != set(PREIMAGE_FIELDS):
        raise VerifyError('invalid-record', 'a revision has exactly ' + ', '.join(PREIMAGE_FIELDS))
    kind = revision['kind']
    if type(kind) is not str or kind not in WRITERS:
        raise VerifyError('invalid-record', 'unknown kind ' + repr(kind))
    if revision['schema'] != kind + '@1':
        raise VerifyError('unsupported-schema', 'unsupported schema ' + repr(revision['schema']))
    author = revision['author']
    if type(author) is not dict or author.get('voice') not in WRITERS[kind]:
        raise VerifyError('invalid-author', kind + ' is written by ' + ' or '.join(sorted(WRITERS[kind])))
    if 'revisionId' in revision:
        algorithm = algorithm_of(revision['revisionId'])
        if algorithm is None:
            raise VerifyError('digest-mismatch', "revisionId is not the digest of the revision's preimage")
    digest = canonical_digest({field: revision[field] for field in PREIMAGE_FIELDS}, _known(algorithm))
    if 'revisionId' in revision and revision['revisionId'] != digest:
        raise VerifyError('digest-mismatch', "revisionId is not the digest of the revision's preimage")
    return digest


def verify_fragment(representation_digest, selector, data):
    """Check a quote against the stored text byte for byte, with no normalization. Returns the quote's digest."""
    data = bytes(data)
    if (
        type(selector) is not dict
        or set(selector) != {'profile', 'start', 'end', 'quote'}
        or selector['profile'] != 'utf8-bytes@1'
        or type(selector['start']) is not int
        or type(selector['end']) is not int
        or type(selector['quote']) is not str
    ):
        raise VerifyError('selector-mismatch', 'a selector is utf8-bytes@1 with integer offsets and a quote')
    start, end, quote = selector['start'], selector['end'], selector['quote']
    try:
        expected = quote.encode('utf-8')
    except UnicodeEncodeError:
        raise VerifyError('selector-mismatch', 'the quote is not well-formed text') from None
    algorithm = algorithm_of(representation_digest)
    if algorithm is None or blob_digest(data, algorithm) != representation_digest:
        raise VerifyError('digest-mismatch', "the representation's bytes do not match its digest")

    def boundary(offset):
        return offset == len(data) or (data[offset] & 0xC0) != 0x80

    if not (0 <= start < end <= len(data)) or not boundary(start) or not boundary(end):
        raise VerifyError('selector-mismatch', 'a selector is a non-empty span inside the text, on code point boundaries')
    try:
        data.decode('utf-8', errors='strict')
    except UnicodeDecodeError:
        raise VerifyError('selector-mismatch', 'the representation is not valid UTF-8 text') from None
    span = data[start:end]
    if span != expected:
        raise VerifyError('selector-mismatch', 'the quote does not equal the stored bytes')
    return blob_digest(span, algorithm)


def skill_digest(files, algorithm='sha256'):
    """The canonical digest of a skill's {path: blob digest} file map, in the project's algorithm."""
    return canonical_digest({path: blob_digest(data, algorithm) for path, data in files.items()}, _known(algorithm))
