import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Pass-through middleware placeholder. The tenant session gate lands with
// BOOP-280.
export function middleware(_request: NextRequest) {
  return NextResponse.next();
}

export const config = {
  matcher: "/((?!_next/static|_next/image|favicon.ico).*)",
};
