[← Development](development.md) · [Back to README](../README.md)

# Task updates

Enable writes in the MCP launch environment with `MOOTEAM_WRITES=on`.
Restart the MCP process after changing this setting. The default upgrade mode
keeps remote mutation disabled. Existing reading tools continue to work.

The assistant first calls `get_task_write_context` with the task link or ID.
This returns the authenticated actor, project participants, eligible workflow
statuses and the task URL. Select people by stable ID and exact name. When
editing an own comment, pass `commentId` to obtain its raw document and revision.

## One instruction

`apply_task_update` accepts this example. All IDs and names below are synthetic.

```json
{
  "operationId": "report-20261130-unique01",
  "task": 123,
  "comment": {
    "document": [
      {
        "type": "unstyled",
        "runs": [
          { "text": "Implemented and checked. ", "styles": ["BOLD"] },
          { "text": "", "mention": { "userId": 20, "expectedName": "Sam Example" } }
        ]
      }
    ]
  },
  "time": { "date": "2026-11-30", "minutes": 15 },
  "status": { "statusId": 4, "expectedName": "Development" },
  "assignee": { "userId": 20, "expectedName": "Sam Example" }
}
```

Each action is optional. The time owner is always the authenticated actor.
The time schema rejects a user ID. Dates are explicit YYYY-MM-DD values.
The current date-only convention starts at 12:00 Europe/Moscow (UTC+03:00).
An explicit `start`, such as `09:00`, selects another local clock time.
Both endpoints must fall on that date. Supported durations are whole minutes
from 1 through 1439, subject to the selected start time. These interval rules
are fixed for an operation and remain the same when it resumes.

The response lists each step as pending, dispatched (outcome awaiting
verification), verified or rejected. A verified comment includes its URL.
On a partial failure, explain which actions succeeded and the error on the
remaining step. For “continue”, send the **same operationId and original request**
again. Use `get_task_update_status` to inspect existing receipts.
If validation of an existing operation fails, the response retains its step
receipts and comment link and includes a `blocked` error with the HTTP status
when available. After access is restored, continue using the same operation ID.
Use a new ID only for a genuinely new user instruction. Keep the original
request in conversation context so pending content can be re-supplied.

## Formatting and files

Text blocks support paragraphs, two heading levels, ordered/unordered lists,
quotes and code blocks. Runs support bold, italic, underline, strikethrough,
code, HTTP(S) links and mentions.

Supply `uploads` with a unique `key`, `name`, `mimeType` and canonical `base64`
bytes. Limit each file using `MOOTEAM_MAX_ATTACHMENT_BYTES`. Total upload bytes
per instruction are capped at 10 MiB and at most ten files. Bytes remain in RAM.
On continuation, a verified upload can omit `base64` while keeping the same
`key`, `name` and `mimeType`. Its saved content hash binds that metadata to the
original instruction, and the saved file ID is reused. Changed metadata or bytes
are rejected. New or unverified uploads require their original bytes.
Older receipts written before content hashes were added require the original
request with bytes for continuation.
An ordered document can contain the following sequence.

```json
[
  { "type": "unstyled", "runs": [{ "text": "Before" }] },
  { "type": "image", "upload": "screenshot-a" },
  { "type": "unstyled", "runs": [{ "text": "Between" }] },
  { "type": "image", "upload": "screenshot-b" }
]
```

The image blocks reference matching image upload keys. Other uploaded files
are ordinary attachments. Each uploaded file is reused by ID during continuation.
Uploading and posting are separate steps. An uploaded file may remain unbound
if posting fails. If an upload response is lost, the operation reports an
unknown file outcome and stops until it can be resolved outside this workflow.

## Editing and deletion

Set `comment.editCommentId` and `comment.expectedRevision` from the write context.
The default `mode: "append"` preserves original blocks, formatting, entities
and attachments while adding new blocks. To change specific text blocks use
`mode: "patch"`, with `blockKeys` listing one existing text-block key for each
replacement document block. Other blocks, images and file associations survive.
The entire edited document, block keys and preservation rules are checked before
the operation's first upload. The current revision is checked again before saving
to detect a concurrent edit.
`mode: "replace"` supports existing plain text documents. Existing embedded
entities require append or patch mode.

`delete_own_comment` takes `operationId`, `task`, `commentId` and
`expectedRevision`. Invoke it only for an explicit deletion request.
Successful earlier workflow steps remain recorded if a later step fails.
Deletion permissions depend on the API account. Time deletion is outside the
exposed write tools.

## Recovery and local storage

`write-operations.json.gz` sits beside the credential file, independently
of change-history settings. It stores intent hashes, IDs, numeric previous
field values, observation time, scoped task/comment links and step states.
An irreversible credential fingerprint allows the same previously authenticated
credential to inspect receipts if the identity endpoint becomes unavailable.
Changed credentials must authenticate successfully before viewing those receipts.
It stores neither source text nor file bytes. Keep the directory private.

Compressed storage is capped at 1 MiB and uncompressed JSON at 8 MiB.
Completed receipts expire after 90 days on a later save. Unresolved operations
remain retained. A full, corrupt or inaccessible journal blocks new mutations.
After expiry or manual removal, old IDs have no deduplication guarantee.

An exclusive cross-process lock covers reconciliation and dispatch.
An abruptly terminated process can leave a `.lock` file. Stop **all** MCP
processes before removing that lock, then restart and resume the original ID.
Receipt files use atomic replacement. A save temporarily needs another bounded
copy. Completed steps remain available after normal process restart.

Comment/time requests with lost responses are compared with complete source
collections and the recorded pre-dispatch IDs. A single matching new record
can be recovered. Ambiguous or incomplete evidence remains unknown.
Concurrent changes to task fields or comment revisions are reported explicitly.
Workflow updates are multiple API calls. Their intermediate outcomes appear in
the tool result and can be inspected using the operation ID.

## See also

- [Tool and API contracts](api.md)
- [Configuration](configuration.md)
- [Development and testing](development.md)
