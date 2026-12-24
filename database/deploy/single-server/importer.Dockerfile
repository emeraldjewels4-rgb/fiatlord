FROM php:8.4-cli
RUN apt-get update && apt-get install -y --no-install-recommends libpq-dev && docker-php-ext-install pdo_pgsql && rm -rf /var/lib/apt/lists/*
COPY scripts/x10_push.php /app/x10_push.php
ENTRYPOINT ["php", "/app/x10_push.php"]
