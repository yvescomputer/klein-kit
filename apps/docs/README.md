# Klein Kit documentation site

The public documentation is a Fumadocs/Next.js app. Product documentation lives in `content/docs/`; keep shared API facts there and point readers to the source types when an exact roster or native protocol shape would otherwise be duplicated.

From the repository root:

```sh
pnpm --filter klein-kit-docs dev
pnpm --filter klein-kit-docs typecheck
pnpm --filter klein-kit-docs build
```

The development server defaults to <http://localhost:3000>. Navigation order lives in `content/docs/meta.json`; the generated `/llms.txt` and `/llms-full.txt` routes use the same content, so stale MDX also becomes stale machine-readable documentation.
