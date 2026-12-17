import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { auth } from "@/lib/auth";

/** RFC 8414 metadata for the issuer `<base>/api/auth`, at its path-inserted location. */
export const GET = oauthProviderAuthServerMetadata(auth);
