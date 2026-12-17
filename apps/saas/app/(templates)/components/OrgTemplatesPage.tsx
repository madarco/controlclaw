"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { orpc } from "@/lib/orpc.client";
import type { OrgTemplateFile, OrgTemplateKind, OrgTemplateListItem } from "../lib/org-templates.schema";
import { OrgTemplateEditor } from "./OrgTemplateEditor";
import { OrgTemplatesList } from "./OrgTemplatesList";
import { NewTemplateLive } from "./NewTemplateMenu";
import type { ProposalDetail, ProposalListItem } from "../lib/template-proposal.schema";
import { TemplateProposalDetail, TemplateProposalsList } from "./TemplateProposals";

/** The Templates list, live: rename and delete call the server and the list is read again. */
export function OrgTemplatesLive({ initial, proposals = [] }: { initial: OrgTemplateListItem[]; proposals?: ProposalListItem[] }) {
  const [items, setItems] = useState(initial);
  const reload = async () => setItems(await orpc.templates.org.list());
  return (
    <>
      <OrgTemplatesList
        items={items}
        newTemplate={<NewTemplateLive />}
        actions={{
          rename: async (id, name) => (await orpc.templates.org.rename({ id, name }), reload()),
          remove: async (id) => (await orpc.templates.org.delete({ id }), reload()),
        }}
      />
      <TemplateProposalsList items={proposals} />
    </>
  );
}

/** One proposed update, live: Delete removes it and goes back to the Templates page. */
export function TemplateProposalLive({ proposal }: { proposal: ProposalDetail }) {
  const router = useRouter();
  return (
    <TemplateProposalDetail
      proposal={proposal}
      onDelete={async () => {
        await orpc.templates.proposals.delete({ id: proposal.id });
        router.push("/dashboard/templates");
        router.refresh();
      }}
    />
  );
}

/** The editor, live: Check and Save go to the server; a saved template opens on its own page. */
export function OrgTemplateEditorLive({
  initial,
  copyOf,
  repairOf,
  captured,
  kind = "template",
  versionOf,
}: {
  initial: { name: string; files: OrgTemplateFile[] };
  kind?: OrgTemplateKind;
  /** A copy of a bundle: saved with the same name in its file, it is that bundle's newer version. */
  versionOf?: string;
  copyOf?: string | null;
  /** A copy of a template with a Doctor repair's change in it. */
  repairOf?: { template: string; step: string; agent: string } | null;
  /** A draft an agent sent: saving it removes the draft kept with that agent. */
  captured?: { vmId: string; id: string; agent: string; leftOut: string[]; agentSays: string[]; fromAgent: string[]; agentPlugins?: Array<{ id: string; package: string }>; agentSteps?: Array<{ step: string; what: string }>; agentSettings?: Array<{ path: string; value: string }>; fromSession?: { files: string[]; steps: Array<{ step: string; kind: string; holds: boolean | null }>; leftOut: string[] }; base: { name: string; scripts: string[] } | null } | null;
}) {
  const router = useRouter();
  return (
    <OrgTemplateEditor
      initial={initial}
      copyOf={copyOf}
      repairOf={repairOf}
      captured={captured}
      kind={kind}
      actions={{ check: (files, kind) => orpc.templates.org.check({ files, kind, ...(versionOf ? { versionOf } : {}) }), save: (input) => orpc.templates.org.save({ ...input, ...(versionOf ? { versionOf } : {}), ...(captured ? { fromCapture: { vmId: captured.vmId, id: captured.id } } : {}) }) }}
      onSaved={(id) => router.push(`/dashboard/templates/${id}`)}
      onCancel={() => router.push("/dashboard/templates")}
    />
  );
}
