# CoaWork: topics, search and the all-workstreams Artifacts view

Step 3 of CoaWork (step 1: session name resolution and the artifact registry for
backfill; see `app/src/main/cowork.js`).

## Idea

A **workstream** is a place (a folder and its sessions). A **topic** is a subject that
cuts across places ("pyramid", "JEPA", "quantum", "macro"). An artifact has one
workstream and zero or more topics.

## Data (state.json, `state.cowork`)

- `artifacts[].topics: string[]`: old artifacts load with `[]`.
- `topics: [{ name, createdAt }]`: one global list. Names are trimmed, unique ignoring
  case, shown as first written, at most 40 characters. A new name on an artifact joins
  the list. At most 10 topics per artifact (the bridge asks for 3 or fewer).
- `savedSearches: [{ id, name, query, createdAt }]`: the same name replaces the query.
- Topic operations (`app/src/main/topics.js`): **rename** (every artifact follows; a name
  that exists is refused: merge instead), **merge A into B** (artifacts with A get B, A
  goes), **delete** (removed from every artifact). They exist so "pyramid" and
  "pyramids" end up as one.

## Search syntax (`app/src/main/artifactsearch.js`, one parser)

| | |
|---|---|
| `roadmap q1` | free words: all must be in the title or description, ignoring case |
| `"declared worlds"` | a quoted phrase is one word |
| `topic:JEPA` | has this topic; repeated: has all of them |
| `kind:design` | this kind; repeated: any of them |
| `ws:polywork` | in this workstream; repeated: any of them |
| `since:2026-11-01`, `since:7d`, `since:30d` | newer than this |

Values with spaces are quoted: `topic:"declared worlds"`. An unknown operator, an empty
value or a bad date is free text. The parser runs in the main process; the view gets the
list back with each item marked `match`, so the view, the palette (`?topic:x ws:y`) and
the bridge (`polycli_list_artifacts` `search`) always agree.

## Bridge (extension 0.3.2)

- `polycli_add_artifact` / `polycli_add_artifacts`: optional `topics` per item. On a
  repeat (same workstream and url or path): given, they **replace** the artifact's
  topics; absent, it keeps them.
- `polycli_list_artifacts`: `topic` and `search` parameters; each artifact comes with
  `topics`. A `ws:` in `search` with no `workstream` parameter looks in all workstreams.
- `polycli_list_topics` (read-only): each topic with its artifact count, so a task reuses
  names. The description of `polycli_add_artifact` tells the task to call it first and to
  propose at most 3 topics.

## View (`app/src/renderer/artifactsview.js`, no new top-level view)

- Scope switch: this workstream, or all (each row then shows its workstream).
- Search box with the syntax above, and **Save search**.
- Topic chips with counts under the box: a click adds or removes `topic:<name>` in the
  box (chips and typing are the same thing).
- Left column: saved searches, kind with counts, date (7 and 30 days), **Manage topics…**
  (rename, merge, delete).
- Row: title and date; second line workstream (in "all"), topics, kind. Row actions:
  **Topics** (edit, with the existing names offered; a hint when a new name looks like an
  existing one) and **Move…**.

## Decisions and limits

- **Session-made items** (pages a session published, documents it wrote) take topics too:
  the first topic registers them as an artifact of their workstream (no Cowork task:
  `linkId: null`), after which they are one row as before. They cannot be **moved**: a
  session made them where it did, and moving a record would leave the session's copy
  behind. Only what Cowork filed moves.
- Moving refuses a target that has the same artifact already, and archived workstreams.
- The Artifacts view's old "All / Sessions / Cowork" filter is replaced by the search.
  The free-text search matches title and description, not the url, path or task name.
- Not done: topics on the board cards or prompts; a per-workstream topic list.

## Opening an item (step 3b)

An item with a url (claude.ai or any https link) opens in the user's default browser through the main process (`artifactActivate`, rule in `artifacts.js` `routeOpen`: https only); an item with only a file keeps the in-app preview. The earlier in-app `<webview>` for claude.ai stayed blank: it was meant by design (0.3) to preview claude.ai artifacts with its own persistent login. To bring that back, the sign-in would have to work in an embedded Electron view (claude.ai is behind a Cloudflare check and sign-in providers such as Google refuse embedded browsers), or the pages would need a public share link that loads without signing in.
