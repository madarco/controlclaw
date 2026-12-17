import { permanentRedirect } from "next/navigation";

/** The page was Docker servers; it is Private cloud now (docs/features/private-cloud.md). */
export default function DockerServersMoved() {
  permanentRedirect("/settings/private-cloud");
}
