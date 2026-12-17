import "server-only";
import { auth, getSession } from "./auth";
import { headers } from "next/headers";
import { db } from "./db";
import { and, eq } from "drizzle-orm";
import { account as accountTable } from "./db/schema/auth";

export async function getRepositories() {
  const session = await auth.api.getSession({
    headers: await headers(), //some endpoint might require headers
  });
  if (!session) {
    throw new Error("Unauthorized");
  }

  const account = await getGithubAccount(session.session.userId);

  const response = await fetch("https://api.github.com/user/repos?sort=updated&per_page=100&type=all", {
    headers: {
      Accept: "application/vnd.github.v3+json",
      Authorization: `Bearer ${account.accessToken}`,
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch repositories: ${response.statusText}`);
  }

  return await response.json();
}

export async function createRepository(repo: string) {
  const session = await auth.api.getSession({
    headers: await headers(), //some endpoint might require headers
  });
  if (!session) {
    throw new Error("Unauthorized");
  }

  const account = await getGithubAccount(session.session.userId);

  // TODO: with ghu token we need either the administration at org level or "repo" scope:
  const response = await fetch("https://api.github.com/user/repos", {
    method: "POST",
    headers: {
      Accept: "application/vnd.github.v3+json",
      Authorization: `Bearer ${account.accessToken}`,
    },
    body: JSON.stringify({
      name: repo,
      private: true,
    }),
  });

  if (!response.ok) {
    throw new Error(`Failed to create new repository: ${response.statusText}`);
  }

  const result = await response.json();
  return { repoUrl: result.clone_url, accessToken: account.accessToken };
}

export async function getGithubAccount(userId: string) {
  // TODO: better-auth have a bug with github not having a refresh token, so we query the db directly:
  const account = await db.query.account.findFirst({
    where: and(eq(accountTable.userId, userId), eq(accountTable.providerId, "github")),
  });
  if (!account) {
    throw new Error("GitHub account not found");
  }
  return account;
}
