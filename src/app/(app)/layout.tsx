import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { requireSession } from "@/lib/session";
import { getServerBootstrap } from "@/lib/server-bootstrap";
import { AppLayout } from "@/components/AppHeader";

export const dynamic = "force-dynamic";

// Shared authenticated shell. Runs getServerBootstrap() once in parallel on the
// initial document request so the browser receives user metadata, platform
// credentials, slim identity map, and settings with 0 extra boot RTTs — and
// keeps AppLayout mounted across all in-app route navigations.
export default async function AuthenticatedLayout({ children }: { children: ReactNode }) {
  const session = await requireSession();
  if (!session) redirect("/login");

  const bootstrap = await getServerBootstrap(session.userId!, session.blueskyDid);
  if (!bootstrap) redirect("/login");

  return <AppLayout bootstrap={bootstrap}>{children}</AppLayout>;
}
