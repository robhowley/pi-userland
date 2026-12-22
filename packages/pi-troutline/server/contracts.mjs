import {
  arr,
  bool,
  hostKind,
  int,
  local,
  map,
  method,
  nul,
  num,
  obj,
  oneOf,
  opt,
  queries,
  remote,
  str,
  union,
  unknown,
} from '@earendil-works/chord';

// Server is the app kit's well-known address. No Node-only imports in page contracts.
const Server = hostKind('server', {});
export const Agent = hostKind('agent', { id: str() });
const atServer = () => Server();
export const Image = obj({ mimeType: oneOf('image/png', 'image/jpeg'), data: str() });
const Nullable = union([str(), nul()]);
const identity = {
  memberId: str(),
  targetToken: str(),
  generation: opt(Nullable),
  view: opt(Nullable),
};
const fence = {
  channel: str(),
  roomId: opt(str()),
  memberId: opt(str()),
  targetToken: opt(str()),
  view: opt(Nullable),
  generation: opt(Nullable),
};
export const Submission = obj({
  ...fence,
  text: str(),
  author: opt(str()),
  revision: opt(int()),
  confirm: opt(bool()),
  choice: opt(str()),
  submissionId: opt(str()),
  recipients: opt(arr(obj(identity))),
  quoteConversation: opt(str()),
  image: opt(Image),
});
const Readout = union([
  obj({
    provider: str(),
    modelId: str(),
    level: str(),
    contextUsage: opt(obj({ percent: union([num(), nul()]), contextWindow: int() })),
  }),
  nul(),
]);
const SelectedMember = obj({
  attached: opt(bool()),
  id: str(),
  nick: str(),
  sessionId: opt(str()),
  file: opt(str()),
  materialized: opt(bool()),
});
const roomFields = {
  name: str(),
  type: oneOf('lobby', 'owned', 'attached'),
  cwd: str(),
  topic: opt(str()),
  closed: opt(bool()),
  revision: opt(int()),
};
export const SavedRoom = obj({
  ...roomFields,
  id: opt(str()),
  cwdId: opt(str()),
  shared: opt(bool()),
  members: opt(arr(SelectedMember, { min: 1, max: 4 })),
  online: opt(bool()),
  status: opt(str()),
  busy: opt(bool()),
});
const memberFields = {
  attached: opt(bool()),
  id: str(),
  nick: str(),
  status: str(),
  busy: bool(),
  online: bool(),
  controls: bool(),
  sessionSettings: bool(),
  sessionCommands: bool(),
  reloadReady: bool(),
  controlView: Nullable,
  generation: Nullable,
  conversationId: Nullable,
  targetToken: str(),
  deferText: bool(),
  waiting: bool(),
  uiRevision: union([int(), nul()]),
  newSessionWait: opt(int()),
  slashNames: arr(str()),
  readout: Readout,
  liveText: str(),
  turnStart: union([num(), nul()]),
  startup: opt(obj({ id: str(), nick: str(), elapsedMs: num() })),
};
const queueFields = {
  queuedPromptIds: arr(str()),
  recallablePromptIds: arr(str()),
  queueOutcomes: opt(
    arr(
      obj({
        id: str(),
        memberId: str(),
        outcome: oneOf('handed-off', 'dropped', 'failed', 'unknown'),
      }),
    ),
  ),
};
const channels = arr(
  union([
    obj({
      ...roomFields,
      ...memberFields,
      ...queueFields,
    }),
    obj({
      ...roomFields,
      roomId: str(),
      members: arr(obj(memberFields)),
      defaultMemberId: str(),
      online: bool(),
      busy: bool(),
      waiting: bool(),
      status: str(),
      ...queueFields,
    }),
    obj({
      ...roomFields,
      online: bool(),
      busy: bool(),
      status: str(),
      controls: opt(bool()),
      sessionSettings: opt(bool()),
      controlView: opt(Nullable),
      readout: opt(Readout),
    }),
  ]),
);
const lineFields = {
  id: str(),
  ts: str(),
  channel: str(),
  kind: oneOf('chat', 'system'),
  author: str(),
  text: str(),
  assistant: opt(bool()),
  roomId: opt(str()),
  submissionId: opt(str()),
  targetMemberId: opt(str()),
  senderMemberId: opt(str()),
  nickAtWrite: opt(str()),
  generation: opt(Nullable),
  fromTerminal: opt(bool()),
  presentation: opt(
    union([
      str(),
      obj({ type: oneOf('notice'), start: int(), end: int() }),
      obj({ type: oneOf('kick'), brackets: arr(int()) }),
      obj({ type: oneOf('queue-recall'), rowId: str() }),
      obj({
        type: oneOf('worker-join'),
        nick: str(),
        cwd: str(),
        directory: str(),
        startupMs: int(),
      }),
    ]),
  ),
  recipients: opt(
    arr(
      obj({
        memberId: str(),
        nick: str(),
        outcome: str(),
        disposition: opt(str()),
        error: opt(str()),
      }),
    ),
  ),
};
const row = obj({ ...lineFields, roomSequence: int() });
const reply = unknown();
export const RoomBoard = remote('troutline.board', {
  version: 1,
  params: {},
  hostAddress: atServer,
  state: { channels, cwds: arr(str()) },
  methods: {
    send: method(Submission, reply),
    queueDraft: method(
      obj({
        ...fence,
        conversationId: str(),
        action: oneOf('recall', 'send', 'discard'),
        id: str(),
        text: opt(str()),
      }),
      reply,
    ),
    dialog: method(
      obj({ ...fence, revision: opt(int()), token: opt(str()), answer: opt(unknown()) }),
      reply,
    ),
  },
});
export const Transcript = remote('troutline.transcript', {
  version: 1,
  params: { channel: str() },
  hostAddress: atServer,
  state: { rows: arr(row) },
});
export const Terminal = remote('troutline.terminal', {
  version: 1,
  params: { lease: str() },
  hostAddress: atServer,
  events: { request: obj({ id: str(), action: str(), payload: unknown() }) },
  methods: {
    attach: method(
      obj({ channel: str(), cwd: str(), nick: opt(str()), sessionId: opt(str()) }),
      str(),
    ),
    selected: method(str(), bool()),
    update: method(
      union([
        obj({ status: str(), busy: bool() }),
        obj({ readout: Readout, readoutRevision: int() }),
        obj({
          author: str(),
          assistant: bool(),
          kind: oneOf('chat', 'system'),
          message: str(),
          presentation: opt(oneOf('interrupted')),
        }),
      ]),
    ),
    finish: method(obj({ id: str(), result: unknown() })),
    detach: method(),
  },
});
export const HostControl = remote('troutline.host', {
  version: 1,
  params: {},
  hostAddress: atServer,
  methods: { open: method(obj({ cwd: str(), name: opt(str()) }), str()), stop: method() },
});
export const Reports = remote('troutline.reports', {
  version: 1,
  params: {},
  hostAddress: atServer,
  methods: {
    activity: method(
      obj({
        incarnation: str(),
        sessionId: str(),
        file: str(),
        materialized: bool(),
        pending: int(),
        images: bool(),
        status: str(),
        busy: bool(),
        liveText: str(),
        waiting: bool(),
        uiRevision: int(),
        readout: Readout,
        slashNames: arr(str()),
      }),
    ),
    line: method(
      obj({
        incarnation: str(),
        sessionId: str(),
        text: str(),
        assistant: bool(),
        interrupted: opt(bool()),
      }),
    ),
  },
});
export const Owned = remote('troutline.owned', {
  version: 1,
  params: { id: str() },
  hostAddress: ({ id }) => Agent({ id }),
  methods: {
    ready: method(),
    prompt: method(
      obj({
        text: str(),
        sessionId: str(),
        mode: oneOf('prompt', 'steer', 'followUp'),
        pendingLimit: int(),
        image: opt(Image),
        imageModel: opt(obj({ provider: str(), modelId: str() })),
      }),
      reply,
    ),
    control: method(
      obj({
        sessionId: str(),
        action: oneOf(
          'status',
          'stop',
          'clearqueue',
          'compact',
          'model',
          'thinking',
          'name',
          'copy',
          'export',
          'reload',
          'new',
          'resume',
          'fork',
          'clone',
        ),
        argument: str(),
        choice: opt(str()),
      }),
      reply,
    ),
    dialog: method(obj({ revision: opt(int()), token: opt(str()), answer: opt(unknown()) }), reply),
  },
});
export const StoredRooms = local('troutline.rooms', {
  version: 1,
  params: {},
  members: {
    rooms: map(SavedRoom),
    channels,
    change: method(obj({ name: str(), previous: opt(int()), room: SavedRoom })),
    withdrawGuest: method(obj({ name: str(), roomId: str(), memberId: str(), wasSolo: bool() })),
    append: method(obj(lineFields), row),
    reserveLine: method(str(), int()),
    commitImage: method(obj({ row, roomId: str(), memberId: str(), targetToken: str() }), row),
    lines: queries(obj({ value: str() }), { inRoom: obj({ channel: str() }) }),
    select: method(
      obj({ name: str(), memberId: str(), file: str(), materialized: bool(), sessionId: str() }),
    ),
  },
});
