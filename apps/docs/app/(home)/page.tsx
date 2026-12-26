import Link from 'next/link';

const providers = ['Codex', 'Claude Code', 'OpenCode', 'Cursor', 'Pi', 'Antigravity'];

export default function HomePage() {
  return (
    <div className="flex flex-col items-center justify-center flex-1 px-6 py-16 text-center">
      <p className="mb-4 text-sm font-medium tracking-widest uppercase text-fd-muted-foreground">
        Yves Computer Company
      </p>
      <h1 className="mb-4 text-4xl font-bold sm:text-5xl">Klein Kit</h1>
      <p className="mb-8 max-w-xl text-lg text-fd-muted-foreground">
        One TypeScript SDK for every local coding agent. Drive Codex, Claude
        Code, OpenCode, Cursor, Pi, and Antigravity through a single, protocol-native
        session API — no API keys, no cloud proxy.
      </p>
      <div className="mb-10 flex gap-3">
        <Link
          href="/docs"
          className="rounded-lg bg-fd-primary px-5 py-2.5 text-sm font-medium text-fd-primary-foreground transition-opacity hover:opacity-90"
        >
          Get started
        </Link>
        <a
          href="https://github.com/yvescomputer/klein-kit"
          className="rounded-lg border px-5 py-2.5 text-sm font-medium transition-colors hover:bg-fd-accent"
        >
          GitHub
        </a>
      </div>
      <pre className="mb-10 rounded-lg border bg-fd-secondary px-5 py-3 text-sm">
        <code>pnpm add @klein-kit/core</code>
      </pre>
      <div className="flex flex-wrap justify-center gap-2">
        {providers.map((p) => (
          <span
            key={p}
            className="rounded-full border px-3 py-1 text-xs text-fd-muted-foreground"
          >
            {p}
          </span>
        ))}
      </div>
    </div>
  );
}
