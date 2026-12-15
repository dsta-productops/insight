import { NextRequest, NextResponse } from "next/server";

/**
 * Gate for the PACKAGED desktop app. The Tauri shell starts this server with a
 * random per-launch INSIGHT_TOKEN and loads its first page as
 * `/?insight_token=<token>`; we turn that into an HttpOnly cookie and redirect to
 * the clean URL. Every later request (pages, API, audio, downloads) must carry
 * the cookie, or the `x-insight-token` header the shell uses for Save As.
 *
 * Effect: another program on this machine, or a web page in a browser, can't
 * read or change the app's data even though the server listens on loopback.
 * It also stops the app being usable from a plain browser tab, so it behaves
 * like a desktop app rather than a local website.
 *
 * INSIGHT_TOKEN is unset in `npm run dev` and every non-packaged run, which
 * leaves the app open exactly as before.
 */
const COOKIE = "insight_token";

function same(a: string | null | undefined, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function middleware(req: NextRequest) {
  const token = process.env.INSIGHT_TOKEN;
  if (!token) return NextResponse.next();

  // DNS-rebinding guard: only answer requests addressed to the loopback name.
  const host = req.headers.get("host") ?? "";
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
    return new NextResponse("Forbidden", { status: 403 });
  }

  if (same(req.nextUrl.searchParams.get(COOKIE), token)) {
    // Answer with a tiny page that sets the cookie and jumps to the clean path.
    // (A redirect can't be used: Next's middleware only accepts absolute
    // Location URLs and rewrites the host to "localhost", but the cookie is
    // stored per host, so the page would arrive without it. A relative
    // navigation from the page keeps the host the window actually used.)
    const clean = new URLSearchParams(req.nextUrl.searchParams);
    clean.delete(COOKIE);
    const qs = clean.toString();
    const path = req.nextUrl.pathname + (qs ? `?${qs}` : "");
    const safe = JSON.stringify(path).replace(/</g, "\\u003c");
    const res = new NextResponse(
      `<!doctype html><meta charset="utf-8"><title>INSIGHT</title><script>location.replace(${safe})</script>`,
      { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
    );
    res.cookies.set(COOKIE, token, { httpOnly: true, sameSite: "strict", path: "/" });
    return res;
  }

  if (same(req.cookies.get(COOKIE)?.value, token) || same(req.headers.get("x-insight-token"), token)) {
    return NextResponse.next();
  }
  return new NextResponse("Forbidden", { status: 403 });
}

export const config = { matcher: "/:path*" };
