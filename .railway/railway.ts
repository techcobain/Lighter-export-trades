// Railway settings for this repository's service. Railway doesn't read this file when it
// deploys: after changing it, preview and apply it to each environment.
//
//   npm install --prefix .railway
//   railway config plan --environment staging
//   railway config apply --environment staging
//
// Variables, databases and generated domains are managed in Railway, not here.
import { defineRailway, github, project, service } from "railway/iac";

// Owns only the service below, so applying it can't touch anything else in the project.
export const partial = "web";

export default defineRailway((ctx) => {
  const branch = ctx.environment === "production" ? "main" : "staging";

  const app = service("web", {
    source: github("techcobain/Lighter-export-trades", { branch, checkSuites: false }),
    build: { buildEnvironment: "V3", builder: "NIXPACKS" },
    start: "uvicorn main:app --host 0.0.0.0 --port ${PORT:-8000}",
    healthcheck: "/",
    replicas: { "europe-west4-drams3a": 1 },
    deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10 },
  });

  return project("Retrieve Trades", { variables: { managed: false }, resources: [app] });
});
