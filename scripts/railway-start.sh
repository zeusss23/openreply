#!/bin/sh
# One image, two Railway services: ROLE=worker runs the DM worker plus the cron
# scheduler; anything else runs migrations and the web app.
set -e
if [ "$ROLE" = "worker" ]; then
  sh scripts/cron.sh &
  exec npm run worker
fi
npx prisma migrate deploy
exec npm run start
