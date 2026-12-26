import { RootProvider } from 'fumadocs-ui/provider/next';
import './global.css';
import { Inter } from 'next/font/google';
import type { Metadata } from 'next';

export const metadata: Metadata = {
  metadataBase: new URL('https://klein-kit.yves.computer'),
  title: {
    default: 'Klein Kit — one SDK for every local coding agent',
    template: '%s | Klein Kit',
  },
  description:
    'One TypeScript SDK for every local coding agent. Drive Codex, Claude Code, OpenCode, Cursor, Pi, and Antigravity through a single, protocol-native session API. By Yves Computer Company.',
};

const inter = Inter({
  subsets: ['latin'],
});

export default function Layout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="en" className={inter.className} suppressHydrationWarning>
      <body className="flex flex-col min-h-screen">
        <RootProvider>{children}</RootProvider>
      </body>
    </html>
  );
}
