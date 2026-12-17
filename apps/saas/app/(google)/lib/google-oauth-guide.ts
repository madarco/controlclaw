import type { ConnectorClientSetup } from "@/app/(integrations)/lib/connectors.schema";

/**
 * The manual steps for creating a Google OAuth client, written once for two places:
 *
 * - the Google page (step 1, "Do it yourself"), where the client JSON is dropped on the page;
 * - the connect dialogs of the Gmail, Calendar, Drive, Sheets and Docs apps
 *   (`connector-guides.ts`), where the client id and secret go into two fields.
 *
 * The reference is the public `controlclaw-google-oauth` skill (https://github.com/madarco/controlclaw-skills),
 * which was run end to end against the Cloud console. When the console moves a page, fix both.
 */

/** The six APIs the Google integration uses, in one console link that turns them all on. */
export const GOOGLE_ENABLE_APIS_URL =
  "console.cloud.google.com/flows/enableapi?apiid=gmail.googleapis.com,calendar-json.googleapis.com,drive.googleapis.com,people.googleapis.com,sheets.googleapis.com,docs.googleapis.com";

export const GOOGLE_OAUTH_DOCS_URL = "https://developers.google.com/workspace/guides/create-credentials";

/**
 * @param finish `file` where the page takes the downloaded client JSON, `fields` where it takes
 *   the client id and secret typed in.
 * @param api Which API the app on screen needs, for a connector dialog; the step still turns on all six.
 */
export function googleOauthSetup({ finish, api }: { finish: "file" | "fields"; api?: string }): Omit<ConnectorClientSetup, "source"> {
  return {
    docsUrl: GOOGLE_OAUTH_DOCS_URL,
    docsLabel: "Google",
    steps: [
      "Open the Google Cloud console (console.cloud.google.com) signed in as the Google account your agents will use, and create a project. One project and one OAuth client cover Gmail, Calendar, Drive, Contacts, Sheets and Docs. No billing is needed.",
      `Turn on the Gmail, Google Calendar, Google Drive, People (for Contacts), Google Sheets and Google Docs APIs in one go: ${GOOGLE_ENABLE_APIS_URL}. Turn on all six, even if you need only some today. Then nothing is refused when you add one later.${api ? ` This app needs the ${api}.` : ""}`,
      "Set up the consent screen at Google Auth Platform → Get started (console.cloud.google.com/auth/overview/create). Fill in the app name people see at sign-in, a support email, the audience and a contact email. Agree to Google’s API Services User Data Policy, then Create.",
      "For the audience, pick Internal if the account is in a Google Workspace organisation and only its users sign in. Nothing expires and there is no warning screen. Otherwise pick External. A gmail.com account can only pick External.",
      "An External app starts in Testing. Under Google Auth Platform → Audience, add the account as a Test user. Then check it is in the table: Save sometimes closes the panel without saving.",
      "Go to Google Auth Platform → Clients → Create client (console.cloud.google.com/auth/clients/create). Choose Web application, leave Authorized JavaScript origins empty, and add the callback URL below under Authorized redirect URIs.",
      finish === "file"
        ? "Select Create, then Download JSON in the dialog and drop the file on this page. Google shows the secret only in that dialog, so keep it open until you have the file."
        : "Select Create, then copy the client ID and client secret into the two fields here. Google shows the secret only in that dialog, so keep it open until you have both.",
      "If you picked External, publish the app, or Google signs the account out every 7 days. Under Branding, fill in the home page, privacy policy and terms links. https://controlclaw.com, https://controlclaw.com/privacy and https://controlclaw.com/terms will do. Then select Publish app under Audience. The app stays unverified, which is fine for a family or a team: you don’t need Google’s review.",
    ],
    help: {
      clientId: "Ends in .apps.googleusercontent.com. It is public.",
      clientSecret: "Starts with GOCSPX-. Copy it when the client is created. If you lose it, add a new secret to the same client from Google Auth Platform → Clients.",
    },
    pitfalls: [
      "“Error 400: redirect_uri_mismatch”: the URI under Clients → Authorized redirect URIs isn’t exactly the one shown above. Google compares the scheme, the case and the trailing slash.",
      "“redirect_uri_mismatch” or “invalid_client” with a new client: Google takes 5 minutes to a few hours to apply new client settings. Wait and try again.",
      "“Google hasn’t verified this app”: expected, in Testing and in production, for an app Google did not review. Select Advanced, then “Go to <app name> (unsafe)”.",
      "“Error 403: access_denied” and “has not completed the Google verification process”: the app is in Testing. The account isn’t a Test user. Add it, or publish the app.",
      "“has not been used in project … or it is disabled”: that API is off in the project. Turn it on (step 2), wait a minute and connect again.",
      "It works for a week and then stops: the app is still in Testing. There Google expires the sign-in 7 days after consent. Publish it (last step) and sign in again.",
    ],
  };
}
