/**
 * Project-wide map of Effect Ref state: every reader and writer of each
 * `Ref` / `SynchronizedRef` / `SubscriptionRef`, keyed by the Ref's
 * declaration so the same Ref reached from several closures or files is one
 * entry. On top of the map, sibling parity: a writer that skips a companion
 * call (publish, invalidate, version bump) that every other writer of the same
 * Ref makes is a lead. Both are source-only; nothing runs.
 */

import { relative } from "node:path"
import type { CallExpression, Node, SourceFile } from "ts-morph"
import { loadTsMorph } from "./ts-morph-loader"

export interface RefAccess {
  readonly file: string
  readonly line: number
  /** The Ref operation, e.g. `set`, `update`, `get`. */
  readonly op: string
  readonly kind: "read" | "write"
  /** The text naming the Ref at this call (`busy`, or `flag` for `import { busy as flag }`). */
  readonly name: string
  /** The named function, method or variable the access sits in. */
  readonly owner: string
  /** Where the enclosing function starts (`file:line:column`): two writers are siblings only if these differ. */
  readonly scope: string
  /** Other effects the owner yields: what a sibling writer is compared on. */
  readonly companions: ReadonlyArray<string>
}

export interface RefEntry {
  readonly id: string
  readonly name: string
  readonly declaredAt?: { readonly file: string; readonly line: number } | undefined
  readonly reads: ReadonlyArray<RefAccess>
  readonly writes: ReadonlyArray<RefAccess>
}

export interface RefParityIssue {
  readonly ref: string
  readonly refId: string
  readonly file: string
  readonly line: number
  readonly owner: string
  /** Companions every other writer makes and this one does not. */
  readonly missing: ReadonlyArray<string>
  /** How many other writers make them. */
  readonly siblings: number
}

export interface RefMap {
  readonly files: number
  readonly refs: ReadonlyArray<RefEntry>
  readonly parity: ReadonlyArray<RefParityIssue>
}

const REF_OP_RE = /^(Ref|SynchronizedRef|SubscriptionRef)\.(\w+)$/
/** Ops that take only the Ref: one argument is the data-first form, never data-last. */
const UNARY_OPS = new Set(["get", "getUnsafe", "unsafeGet", "changes"])

/**
 * The Ref a call acts on. Data-first `Ref.set(busy, false)` names it first;
 * data-last `Ref.set(false)` gets it from the pipe: `busy.pipe(Ref.set(false))`,
 * `pipe(busy, Ref.set(false))`, or `Ref.set(false)(busy)`.
 */
const refArgumentOf = (call: CallExpression, op: string): Node | undefined => {
  const { SyntaxKind } = loadTsMorph()
  const args = call.getArguments()
  if (UNARY_OPS.has(op) || args.length >= 2) return args[0]
  const parent = call.getParent()?.asKind(SyntaxKind.CallExpression)
  if (!parent) return undefined
  if (parent.getExpression() === call) return parent.getArguments()[0]
  const callee = parent.getExpression()
  const index = parent.getArguments().indexOf(call)
  if (callee.asKind(SyntaxKind.PropertyAccessExpression)?.getName() === "pipe" && index === 0) {
    return callee.asKindOrThrow(SyntaxKind.PropertyAccessExpression).getExpression()
  }
  if (callee.getText() === "pipe" && index === 1) return parent.getArguments()[0]
  return undefined
}
const NOT_ACCESS = new Set(["make", "makeUnsafe", "unsafeMake", "changes"])
const READ_OPS = new Set(["get", "getUnsafe", "unsafeGet"])
/** Effects too common to tell writers apart. */
const NOISE_RE =
  /^Effect\.(sync|succeed|void|annotate\w*|sleep|withSpan|fail|die|asVoid)$|(^|\.)log\w*$|\.(make|unsafeMake)$/i

const isFunctionLike = (n: Node): boolean =>
  /Function|ArrowFunction|MethodDeclaration|Constructor|Accessor/.test(n.getKindName())

const ownerFunction = (n: Node): Node | undefined => n.getFirstAncestor(isFunctionLike)

/** The nearest name a reader would search for: variable, function, method, property. */
const ownerName = (n: Node): string => {
  const { SyntaxKind } = loadTsMorph()
  for (let cur: Node | undefined = n.getParent(); cur; cur = cur.getParent()) {
    const named = cur.asKind(SyntaxKind.VariableDeclaration) ??
      cur.asKind(SyntaxKind.FunctionDeclaration) ??
      cur.asKind(SyntaxKind.MethodDeclaration) ??
      cur.asKind(SyntaxKind.PropertyAssignment) ??
      cur.asKind(SyntaxKind.PropertyDeclaration)
    const name = named?.getName()
    if (name && !/^[{[]/.test(name)) return name
  }
  return `<anonymous>@${String(n.getStartLineNumber())}`
}

const isYieldedIn = (call: Node, fn: Node): boolean =>
  call.getFirstAncestor((a) => a === fn || a.getKindName() === "YieldExpression")?.getKindName() === "YieldExpression"

const refIdOf = (
  arg: Node,
  file: string,
  root: string
): { id: string; name: string; declaredAt?: RefEntry["declaredAt"] } => {
  const { SyntaxKind } = loadTsMorph()
  const nameNode = arg.asKind(SyntaxKind.PropertyAccessExpression)?.getNameNode() ?? arg.asKind(SyntaxKind.Identifier)
  let symbol = nameNode?.getSymbol()
  if (symbol?.isAlias()) symbol = symbol.getAliasedSymbol() ?? symbol
  const decl = symbol?.getDeclarations()[0]
  const text = arg.getText()
  if (!decl) return { id: `${file}::${text}`, name: text }
  const declFile = relative(root, decl.getSourceFile().getFilePath()) || decl.getSourceFile().getBaseName()
  const line = decl.getStartLineNumber()
  return { id: `${declFile}:${String(line)}:${symbol!.getName()}`, name: text, declaredAt: { file: declFile, line } }
}

/** `PubSub.publish(changes)` keeps its first argument; a method call keeps its callee. */
const companionOf = (call: Node): string | undefined => {
  const { SyntaxKind } = loadTsMorph()
  const start = call.asKind(SyntaxKind.CallExpression)
  if (!start) return undefined
  let c: CallExpression = start
  // `x(...).pipe(...)`: the companion is x, not the pipe. A plain subject is the
  // data-last argument of the first step: `changes.pipe(PubSub.publish(1))` and
  // `pipe(changes, PubSub.publish(1))` key like `PubSub.publish(changes, 1)`.
  for (;;) {
    const calleeExpr = c.getExpression()
    const access = calleeExpr.asKind(SyntaxKind.PropertyAccessExpression)
    const isMethodPipe = access?.getName() === "pipe"
    if (!isMethodPipe && calleeExpr.getText() !== "pipe") break
    const subject = access && isMethodPipe ? access.getExpression() : c.getArguments()[0]
    const step = isMethodPipe ? c.getArguments()[0] : c.getArguments()[1]
    const subjectCall: CallExpression | undefined = subject?.asKind(SyntaxKind.CallExpression)
    if (subjectCall) {
      c = subjectCall
      continue
    }
    const stepCall = step?.asKind(SyntaxKind.CallExpression)
    const stepCallee = stepCall?.getExpression().getText() ?? ""
    if (!subject || !/^[A-Z]\w*\.\w+$/.test(stepCallee) || NOISE_RE.test(stepCallee)) return undefined
    return subject.getText().length <= 40 ? `${stepCallee}(${subject.getText()})` : stepCallee
  }
  const callee = c.getExpression().getText()
  if (NOISE_RE.test(callee) || /^(Ref|SynchronizedRef|SubscriptionRef)\.get$/.test(callee)) return undefined
  const first = c.getArguments()[0]
  return /^[A-Z]\w*\.\w+$/.test(callee) && first && first.getText().length <= 40
    ? `${callee}(${first.getText()})`
    : callee.length <= 60
    ? callee
    : undefined
}

/** Effects the function yields directly (not inside nested functions). */
const companionsOf = (fn: Node | undefined, self: string): ReadonlyArray<string> => {
  if (!fn) return []
  const { SyntaxKind } = loadTsMorph()
  const out = new Set<string>()
  for (const y of fn.getDescendantsOfKind(SyntaxKind.YieldExpression)) {
    if (!y.getAsteriskToken() || ownerFunction(y) !== fn) continue
    const expr = y.getExpression()
    const c = expr ? companionOf(expr) : undefined
    if (c && !c.endsWith(`(${self})`)) out.add(c)
  }
  return [...out].sort()
}

export const buildRefMap = (sourceFiles: ReadonlyArray<SourceFile>, root = process.cwd()): RefMap => {
  const { SyntaxKind } = loadTsMorph()
  const entries = new Map<
    string,
    { id: string; name: string; declaredAt?: RefEntry["declaredAt"]; reads: Array<RefAccess>; writes: Array<RefAccess> }
  >()
  for (const sf of sourceFiles) {
    const file = relative(root, sf.getFilePath()) || sf.getBaseName()
    const sites: Array<{ site: Node; op: string; arg: Node }> = []
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const m = REF_OP_RE.exec(call.getExpression().getText())
      if (!m || NOT_ACCESS.has(m[2]!)) continue
      // A data-last call resolves against the first step of its pipe.
      const arg = refArgumentOf(call, m[2]!)
      if (arg) sites.push({ site: call, op: m[2]!, arg })
    }
    // Uncalled unary ops passed to a pipe: `busy.pipe(Ref.get)`, `pipe(busy, Ref.get)`
    for (const access of sf.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)) {
      const m = REF_OP_RE.exec(access.getText())
      if (!m || !UNARY_OPS.has(m[2]!) || m[2] === "changes") continue
      const arg = pipeSubjectOf(access)
      if (arg) sites.push({ site: access, op: m[2]!, arg })
    }
    sites.sort((a, b) => a.site.getStart() - b.site.getStart())
    for (const { site: call, op, arg } of sites) {
      const ref = refIdOf(arg, file, root)
      const entry = entries.get(ref.id) ?? { ...ref, reads: [], writes: [] }
      entries.set(ref.id, entry)
      const fn = ownerFunction(call)
      const scopeNode = fn ?? sf
      const { line: scopeLine, column: scopeColumn } = sf.getLineAndColumnAtPos(scopeNode.getStart())
      const access: RefAccess = {
        file,
        line: call.getStartLineNumber(),
        op,
        name: arg.getText(),
        kind: READ_OPS.has(op) ? "read" : "write",
        // A yielded result binding (`const previous = yield* Ref.getAndSet(...)`) names a
        // value, not an owner: label it with the function. `const read = Ref.get(x)` keeps its name.
        owner: fn && isYieldedIn(call, fn) ? ownerName(fn) : ownerName(call),
        scope: `${file}:${String(scopeLine)}:${String(scopeColumn)}`,
        companions: READ_OPS.has(op) ? [] : companionsOf(fn, arg.getText())
      }
      ;(access.kind === "read" ? entry.reads : entry.writes).push(access)
    }
  }
  const refs = [...entries.values()].sort((a, b) => a.id.localeCompare(b.id))
  return { files: sourceFiles.length, refs, parity: refs.flatMap(parityOf) }
}

/** Writers grouped by owner; a companion all other owners (two or more) make is missing from the rest. */
const parityOf = (ref: RefEntry): ReadonlyArray<RefParityIssue> => {
  const byOwner = new Map<string, { first: RefAccess; companions: Set<string> }>()
  for (const w of ref.writes) {
    const key = w.scope
    const g = byOwner.get(key) ?? { first: w, companions: new Set<string>() }
    for (const c of w.companions) g.companions.add(c)
    byOwner.set(key, g)
  }
  const owners = [...byOwner.values()]
  if (owners.length < 3) return []
  const issues: Array<RefParityIssue> = []
  for (const owner of owners) {
    const others = owners.filter((o) => o !== owner)
    const shared = [...others[0]!.companions].filter((c) => others.every((o) => o.companions.has(c)))
    const missing = shared.filter((c) => !owner.companions.has(c))
    if (missing.length === 0) continue
    issues.push({
      ref: ref.name,
      refId: ref.id,
      file: owner.first.file,
      line: owner.first.line,
      owner: owner.first.owner,
      missing,
      siblings: others.length
    })
  }
  return issues
}

/** The subject of a pipe the node is a step of: `subject.pipe(node)` or `pipe(subject, node)`, first step only. */
const pipeSubjectOf = (node: Node): Node | undefined => {
  const { SyntaxKind } = loadTsMorph()
  const parent = node.getParent()?.asKind(SyntaxKind.CallExpression)
  if (!parent || parent.getExpression() === node) return undefined
  const index = parent.getArguments().indexOf(node)
  const pipeAccess = parent.getExpression().asKind(SyntaxKind.PropertyAccessExpression)
  if (pipeAccess?.getName() === "pipe" && index === 0) return pipeAccess.getExpression()
  if (parent.getExpression().getText() === "pipe" && index === 1) return parent.getArguments()[0]
  return undefined
}

/** Read and map a list of files, resolving imports between them. */
export const buildRefMapFromPaths = (paths: ReadonlyArray<string>, root = process.cwd()): RefMap => {
  const { Project } = loadTsMorph()
  const project = new Project({
    skipAddingFilesFromTsConfig: true,
    skipFileDependencyResolution: true,
    compilerOptions: { allowJs: false, strict: true }
  })
  const files = paths.map((p) => project.addSourceFileAtPath(p))
  return buildRefMap(files, root)
}

export const renderRefMapJson = (map: RefMap, pretty: boolean): string => JSON.stringify(map, null, pretty ? 2 : 0)

const loc = (a: { file: string; line: number }) => `${a.file}:${String(a.line)}`

export const renderRefMapMarkdown = (map: RefMap): string => {
  const written = map.refs.filter((r) => r.writes.length > 0)
  const lines = [
    "# Ref map",
    "",
    `${String(map.files)} files · ${String(map.refs.length)} Refs · ${String(written.length)} written · ${
      String(map.parity.length)
    } parity lead(s)`,
    ""
  ]
  if (map.parity.length > 0) {
    lines.push("## Writers missing a companion", "")
    for (const p of map.parity) {
      lines.push(
        `- \`${p.ref}\` written in \`${p.owner}\` (${loc(p)}) without ${
          p.missing.map((m) => `\`${m}\``).join(", ")
        }, which the other ${String(p.siblings)} writers make.`
      )
    }
    lines.push("")
  }
  lines.push("## Refs", "", "| Ref | Declared | Writers | Readers |", "|---|---|---|---|")
  for (const r of written) {
    const owners = [...new Set(r.writes.map((w) => `${w.owner} (${loc(w)})`))]
    lines.push(
      `| \`${r.name}\` | ${r.declaredAt ? loc(r.declaredAt) : "unresolved"} | ${owners.join("<br>")} | ${
        String(r.reads.length)
      } |`
    )
  }
  return lines.join("\n")
}
