import Link from 'next/link';

export default function Home() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 p-8">
      <h1 className="text-3xl font-semibold">Multi Tetris</h1>
      <p>Play a local single-player game.</p>
      <Link className="rounded bg-foreground px-4 py-2 text-background" href="/game">
        Play
      </Link>
    </main>
  );
}
