// The client alone: what it needs at run time is Y.js, never Slate or textbit.
// The document model (`defineType`, `toJSON` and the rest) is in `./model`;
// its types are here too, so a handle's types can be named from one place.
export * from './client'
export type { Comments } from './commentsHandle'
export type {
  ActorClaim,
  Capabilities,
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
