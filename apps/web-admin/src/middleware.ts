import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Pass-through middleware placeholder. The platform-admin cookie gate lands
// with BOOP-279.
export function middleware(_request: NextRequest) {
  return NextResponse.next();
}

export const config = {
  matcher: "/((?!_next/static|_next/image|favicon.ico).*)",
};
