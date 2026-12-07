# Changelog

## 3.0.0-beta.2 (2026-12-07)

For hosts with their own server and stored format. Only additions.

- `newId` on `createTextbitEditor`, `Textbit.Root`, `repairField` and `createCommentStore`:
  every id textbit makes comes from it. Plugins make theirs with `TextbitEditor.newId(editor)`.
- `repairValue`: the repair of `repairField`, on a document kept as a value.
- `aliases` on a plugin's element: older names of its type, which the repair renames.
- `anchorRanges`: where each comment anchor is, as block ids and offsets, for a server.
- `copy` on a plugin: what a copy or cut from its element puts on the clipboard.
- `host` on a plugin, typed by the host through `TBPluginHost`.
- Headless docs: repairing a document another server holds.

## 3.0.0-beta.1 (2026-12-04)

The first beta of textbit 3: shared editing on Y.js 14 with a binding of textbit's own, comments, suggestions, who wrote what, agents in the document, and a document model without a user interface (`@dotvoid/textbit/headless`).

A beta: the API may still change before 3.0.0, which comes when Y.js 14.0
does. Until then textbit is built against Y.js's release candidate 14.0.0-rc.30.

- What is new: [What's new in 3.0](https://github.com/dotvoid/textbit/blob/main/docs/guides/whats-new-in-3.md)
- From textbit 2: [Upgrading from 2.x](https://github.com/dotvoid/textbit/blob/main/docs/guides/upgrading-from-2.md)
