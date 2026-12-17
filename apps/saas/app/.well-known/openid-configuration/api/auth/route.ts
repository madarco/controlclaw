import { oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { auth } from "@/lib/auth";

/** OIDC discovery for the issuer `<base>/api/auth`, for clients that look here instead of RFC 8414. */
export const GET = oauthProviderOpenIdConfigMetadata(auth);
