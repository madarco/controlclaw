import { requirePagePermission } from "@/lib/page-guard";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { runGetIncludedAi } from "../lib/included-ai.server";
import { runListProviders } from "../lib/llm.server";
import { runGetWebSearch } from "@/app/(web-search)/lib/web-search.server";
import { WebSearchCard } from "@/app/(web-search)/components/WebSearchCard";
import { IncludedAiCard } from "./IncludedAiCard";
import { ProvidersPanel } from "./ProvidersPanel";

/** `/settings/ai-models`: the organization's AI providers, held by its firewall. */
export default async function ProvidersPage() {
  const session = await requirePagePermission("manageLlm");
  const [initial, included, webSearch] = await Promise.all([
    runListProviders(session.organizationId, session.memberRole ?? ""),
    runGetIncludedAi(session.organizationId, session.memberRole ?? ""),
    runGetWebSearch(session.organizationId, session.memberRole ?? ""),
  ]);
  return (
    <ConsolePage>
      <PageHead
        title="AI models"
        sub="Set up the AI providers your agents answer with and the web search they use. Your firewall stores the keys, not ControlClaw."
      />
      <div className="grid gap-4">
        <IncludedAiCard initial={included} />
        <ProvidersPanel initial={initial} />
        <WebSearchCard initial={webSearch} />
      </div>
    </ConsolePage>
  );
}
