import { Sparkles } from "lucide-react";
import { PageHead } from "./PageHead";

interface ComingSoonPlaceholderProps {
  title: string;
  description: string;
  icon?: React.ComponentType<{ className?: string }>;
}

export function ComingSoonPlaceholder({ title, description, icon: Icon = Sparkles }: ComingSoonPlaceholderProps) {
  return (
    <div className="mx-auto max-w-[1180px] px-6 pt-[30px] pb-24 md:px-9">
      <PageHead title={title} sub={description} />

      <div className="overflow-hidden rounded-[14px] border border-line bg-surface">
        <div className="flex flex-col items-center justify-center px-6 py-16 text-center text-[13px] text-ink-2">
          <div className="mb-3 grid h-12 w-12 place-items-center rounded-[14px] bg-bg-2 text-ink-2">
            <Icon className="h-5 w-5" />
          </div>
          <div className="text-[15px] font-semibold text-ink">Coming soon</div>
          <p className="mt-1.5 max-w-md text-[13px] text-ink-2">
            This page isn’t ready yet.
          </p>
        </div>
      </div>
    </div>
  );
}
