import type { Metadata } from "next";
import { AgentRunView } from "@/components/app/views/AgentRunView";
export const metadata: Metadata = { title: "AI agent run" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AgentRunView id={decodeURIComponent(id)} />;
}
