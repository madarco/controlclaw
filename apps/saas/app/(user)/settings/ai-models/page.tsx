import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "AI models",
  description: "The AI accounts your agents answer with",
};

export { default } from "@/app/(llm)/components/ProvidersPage";
