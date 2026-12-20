// SPEC-REF:
//   docs/strategy/2026-07-23-relaunch-master-plan.md §4.1 (scenario source ②:
//     application scenario — inject_target.process_name → built-in category
//     map: VSCode/terminal→coding; Outlook→email; WeChat→chat. App NAME only,
//     never screen contents — the privacy contrast with Wispr's screen-reading)
//   docs/rebuild/04-PROTOCOL-SPEC.md §3.5 (focus:state.process_name is the
//     desktop FocusTarget.app_name VERBATIM — executable basename, extension
//     already stripped: canonical 'explorer', never 'explorer.exe')
//
// Source ② of the three-source scenario context. Pure, deterministic map from a
// focus process basename to one of a small closed set of application categories,
// then to a short English descriptor rendered into the (delimited, non-
// instruction) scenario block. Only the app name is consulted — no window title,
// no screen contents. An unmapped process yields `undefined` (contributes
// nothing to the prompt), never a guess.
//
// WIRED (WP-R4-4): server-core now tracks the PC's latest focus:state
// process_name per room (RoomStore.setFocusProcess, populated from the
// focus:state relay; cleared on PC disconnect / room switch). compose.handler
// reads it (RoomStore.getFocusProcess) and fills ComposeStartArgs.processName,
// which resolveScenarioContext threads into this map — so the app-scenario
// descriptor is live in production compose prompts, not just unit-tested.

export type AppCategory = 'coding' | 'email' | 'chat';

// Basenames are matched case-insensitively. Values are the desktop
// FocusTarget.app_name form (extension already stripped upstream).
const CATEGORY_BY_PROCESS: Readonly<Record<string, AppCategory>> = {
  // coding — editors / IDEs
  code: 'coding', 'code - insiders': 'coding', cursor: 'coding', devenv: 'coding',
  idea64: 'coding', idea: 'coding', pycharm64: 'coding', pycharm: 'coding',
  webstorm64: 'coding', webstorm: 'coding', goland64: 'coding', goland: 'coding',
  clion64: 'coding', rider64: 'coding', 'sublime_text': 'coding', atom: 'coding',
  rustrover64: 'coding', zed: 'coding', neovide: 'coding', gvim: 'coding',
  // card CTX-1 — more editors/IDEs (Windows exe stems, macOS/Linux executable names)
  windsurf: 'coding', 'code-insiders': 'coding', codium: 'coding', vscodium: 'coding',
  phpstorm64: 'coding', phpstorm: 'coding', datagrip64: 'coding', studio64: 'coding',
  fleet: 'coding', xcode: 'coding', 'sublime text': 'coding',
  // coding — terminals
  windowsterminal: 'coding', wt: 'coding', powershell: 'coding', pwsh: 'coding',
  cmd: 'coding', conhost: 'coding', alacritty: 'coding', wezterm: 'coding',
  wezterm_gui: 'coding', hyper: 'coding', mintty: 'coding', kitty: 'coding',
  // card CTX-1 — more terminals
  'wezterm-gui': 'coding', iterm2: 'coding', terminal: 'coding', warp: 'coding',
  ghostty: 'coding', tabby: 'coding', konsole: 'coding', 'gnome-terminal-server': 'coding',
  kgx: 'coding',
  // email
  outlook: 'email', hxoutlook: 'email', thunderbird: 'email', mailspring: 'email',
  em_client: 'email', emclient: 'email', 'em client': 'email',
  // chat / IM
  wechat: 'chat', weixin: 'chat', telegram: 'chat', 'telegram desktop': 'chat',
  slack: 'chat', discord: 'chat', qq: 'chat', tim: 'chat', dingtalk: 'chat',
  feishu: 'chat', lark: 'chat', whatsapp: 'chat', signal: 'chat', element: 'chat',
};

const DESCRIPTOR_BY_CATEGORY: Readonly<Record<AppCategory, string>> = {
  coding: 'writing code or technical content (a code editor or terminal is focused)',
  email: 'composing an email',
  chat: 'writing a chat / instant message',
};

/** Map a focus process basename to a category, or undefined when unmapped. */
export function appCategoryFor(processName: string | undefined): AppCategory | undefined {
  if (!processName) return undefined;
  // Object.hasOwn, not a bare index: 'constructor' / '__proto__' are process
  // names like any other and must come back unmapped, not as a prototype member.
  const key = processName.trim().toLowerCase();
  return Object.hasOwn(CATEGORY_BY_PROCESS, key) ? CATEGORY_BY_PROCESS[key] : undefined;
}

/** The prompt-facing descriptor for a process, or undefined when unmapped. */
export function appCategoryDescriptor(processName: string | undefined): string | undefined {
  return appCategoryDescriptorFor(appCategoryFor(processName));
}

/** The prompt-facing descriptor for a category, or undefined for none. */
export function appCategoryDescriptorFor(category: AppCategory | undefined): string | undefined {
  return category ? DESCRIPTOR_BY_CATEGORY[category] : undefined;
}

// ── 04 §3.3-c — the speaker's own declaration (`focus_category`) ─────────────
//
// A speaker that types into the window in front of it (FlowMic Solo) has no PC
// in its room to report a focus, so it states the category itself on
// `audio:start` / `compose:start`. Three rules, all decided here so the STT path
// (engine/stt-factory.ts `makeSttSessionFactory`) and the compose path
// (socket/handlers/compose.handler.ts, compose/index.ts `createComposeFactory`)
// cannot answer them differently:
//   · key present (any value) ⇒ the category comes ONLY from it; exactly
//     'coding' | 'email' | 'chat' is that category, anything else is none, and
//     the room PC's focus is NOT consulted (it answers a different question:
//     what another machine has focused);
//   · key absent, or present as `undefined` (JSON cannot carry it) ⇒ not
//     declared ⇒ the room PC's focus, exactly as before;
//   · nothing here rejects a frame and nothing here is stored.

/** What the speaker declared for this session / compose run. */
export type FocusCategoryDeclaration =
  | { readonly declared: false }
  | { readonly declared: true; readonly category: AppCategory | undefined };

const NOT_DECLARED: FocusCategoryDeclaration = { declared: false };

/** The rule over the raw frame value and whether its key was on the frame. */
export function declaredFocusCategory(present: boolean, value: unknown): FocusCategoryDeclaration {
  if (!present || value === undefined) return NOT_DECLARED;
  const category = value === 'coding' || value === 'email' || value === 'chat' ? value : undefined;
  return { declared: true, category };
}

/** Reads `focus_category` off a parsed `audio:start` / `compose:start` frame. */
export function readFocusCategory(frame: object): FocusCategoryDeclaration {
  return declaredFocusCategory(Object.hasOwn(frame, 'focus_category'), (frame as { focus_category?: unknown }).focus_category);
}

/** `{ focusCategory }` when the frame declared one, `{}` otherwise — spread into
 *  SttStartArgs / ComposeStartArgs so an undeclared frame builds the same args as before. */
export function focusCategoryArg(frame: object): { focusCategory?: FocusCategoryDeclaration } {
  const focusCategory = readFocusCategory(frame);
  return focusCategory.declared ? { focusCategory } : {};
}

/** The session's category: a declaration wins outright; otherwise the room
 *  PC's focus process, read only when needed. */
export function resolveAppCategory(
  declaration: FocusCategoryDeclaration | undefined,
  roomFocusProcess: () => string | undefined,
): AppCategory | undefined {
  return declaration?.declared === true ? declaration.category : appCategoryFor(roomFocusProcess());
}
