import { redirect } from "next/navigation";

// The old test registration form has been replaced by the guided onboarding wizard.
export default function RegisterPage() {
  redirect("/onboarding");
}
