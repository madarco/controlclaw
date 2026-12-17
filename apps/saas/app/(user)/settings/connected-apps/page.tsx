import { redirect } from "next/navigation";

/** Connected apps moved to the Devices page, as its Apps section. Old links and bookmarks land there. */
export default function ConnectedAppsPage() {
  redirect("/dashboard/devices#apps");
}
