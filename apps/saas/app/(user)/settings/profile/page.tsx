import { ProfilePage } from "../../components/ProfilePage";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Account settings",
  description: "Manage your account settings and profile",
};

export default function ProfileRoute() {
  return <ProfilePage />;
}
