---
title: Secrets
description: Let agents use API credentials without storing the values on their machines.
---

Open **Settings → Secrets** to add an API token. For a username and password an agent signs in to a website with, use [Website logins](website-logins.md) further down the same page. Choose an environment variable name, enter the value, and specify the hosts, request locations, and agents that may use it.

Your firewall holds the encrypted value. Each assigned agent gets a different placeholder such as `CC-SEC-…` in its OpenClaw environment. A skill can use `$GITHUB_TOKEN` normally. When a request passes through your firewall, it replaces the placeholder only where your rules allow it.

## Replacement rules

- Hosts are exact names such as `api.github.com`, or subdomains such as `*.example.com`. That wildcard covers `api.example.com` but not `example.com`. A bare `*` is rejected.
- A header rule names one header. An optional prefix is part of the match: for `Authorization` with `Bearer `, the request must contain exactly `Bearer <placeholder>`.
- A query rule names one parameter, whose complete value must be the placeholder.
- Bodies and URL paths are not supported. The firewall leaves placeholders in other locations untouched.
- A placeholder from one agent does not work on another agent. Uninspected tunnels and residential exit traffic cannot swap credentials.

Choose one or several agents, or select **All current agents**. New agents need a separate assignment. An agent restart activates the new environment. Offline agents show a pending update and retry automatically.

## Confirmation

Creating a secret, replacing its value, adding hosts or locations, and assigning more agents require a six-digit code delivered through an approved channel. Read the requested hosts, locations, and agents in that message before confirming. Codes expire after ten minutes.

Deleting a secret, removing assignments, or narrowing the rules needs no code. The firewall revokes access before removing placeholders from agents, including agents that are offline.

## Values stay private

The console lists names, rules, and assignments. It never shows a value, its length, or its last characters. **Replace value** accepts a new value without retrieving the old one. The password field clears after submission. Activity records the secret name and destination, never the value.

Values travel through the encrypted firewall command queue and its ciphertext is cleared when the firewall takes the command. The firewall stores values encrypted under its own box key. They are included in encrypted firewall backups. Keep credentials out of ordinary agent prompts, files, and environment settings.

Only allow destinations you trust to receive the credential. A destination service receives the real value and controls its own responses and logs.
