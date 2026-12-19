/** @type {import('pm2').StartOptions} */
// For running the app by hand. Production does not use this file: the server's
// app-deploy has its own. NAME and PORT come from app.config.
const env = {
  NODE_ENV: "production",
  PORT: process.env.PORT || 3000,
};

module.exports = {
  apps: [
    {
      name: process.env.NAME || "default-app",
      script: "server.js",
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork",
      env,
      env_production: env,
    },
  ],
};
