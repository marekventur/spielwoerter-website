/** @type {import('pm2').StartOptions} */
// NAME and PORT are set by post_deploy.sh from app.config
const env = {
  NODE_ENV: "production",
  PORT: process.env.PORT || 3000,
};

// post_deploy.sh exports APP_USER when it runs as root on the server: the app
// then runs as that system user instead of root. Unset (a dev box, a manual
// pm2 start), it runs as whoever runs pm2, with that user's own HOME.
//
// HOME: pm2 leaves HOME unreliable for a process it starts as another user,
// so it is set to the one directory that user owns. The sync job's git runs
// with it too.
let runAs = {};
if (process.env.APP_USER) {
  runAs = { uid: process.env.APP_USER, gid: process.env.APP_USER };
  env.HOME = `${__dirname}/data`;
}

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
      ...runAs,
      // The database lives in data/ (DATABASE_PATH=./data/app.db in .env),
      // which deploy.sh excludes from its rsync and post_deploy.sh hands to
      // the app user. post_deploy.sh knows only data/: a database anywhere
      // else must be created and given to the app user (0700) by hand, and
      // the backup's temporary copy is written beside the database.
    },
  ],
};
