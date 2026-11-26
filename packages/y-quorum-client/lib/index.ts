// The client alone: what it needs at run time is Y.js, never Slate or textbit.
// The document model (`defineType`, `toJSON` and the rest) is in `./model`;
// its types are here too, so a handle's types can be named from one place.
export { createClient, splitUpdate } from './client'
export * from './clientTypes'
export type { Comments } from './commentsHandle'
export {
  indexedDb, type HandedBack, type HandedBackWhy, type IndexedDbOptions, type KeptCopy, type LocalStore,
  type PersonStore, type Unsent
} from './local'
export type {
  ActorClaim,
  Capabilities,
  CreateResult,
  CommentRights,
  DocumentRecord,
  Layer,
  Limits,
  Person,
  Presence,
  PresenceEntry,
  Principal,
  ReasonCode,
  VersionInfo
} from './protocol'
export type * from './model'
