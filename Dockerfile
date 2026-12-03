# Etapa de construcción
FROM node:22.23.4-slim AS builder

# Establecer el directorio de trabajo
WORKDIR /usr/src/app

# Copiar los archivos de dependencias
COPY package*.json ./
COPY prisma ./prisma/

# Instalar dependencias solo para la construcción
RUN apt-get update && apt-get install -y \
    python3 \
    build-essential \
    openssl \
    && npm ci \
    && apt-get purge -y --auto-remove python3 build-essential \
    && rm -rf /var/lib/apt/lists/*

# Copiar el resto de los archivos del proyecto
COPY . .

# Ejecutar Prisma generate
RUN npx prisma generate

# Construir la aplicación
RUN npm run build

# Etapa final
FROM node:22.23.4-slim

# Establecer el directorio de trabajo
WORKDIR /usr/src/app

# Instalar OpenSSL y tzdata (requerido para que TZ resuelva zonas con nombre, ej. America/El_Salvador)
RUN apt-get update && apt-get install -y openssl tzdata

# Copiar los archivos necesarios desde la etapa de construcción
COPY --from=builder /usr/src/app/package*.json ./
COPY --from=builder /usr/src/app/dist ./dist
COPY --from=builder /usr/src/app/prisma ./prisma
COPY --from=builder /usr/src/app/public ./public

# No build ARGs here on purpose: none of these vars affect what gets
# compiled (NestJS reads them from process.env at runtime, not at build
# time), so they're supplied via docker-compose.yml's `environment:`
# instead — that also means they never get baked into an image layer.

# Instalar dependencias solo para producción
RUN npm ci --omit=dev

# Usuario sin privilegios que ya trae la imagen oficial de Node (uid 1000);
# el código queda de root y solo lectura para él.
USER node

# Exponer el puerto de la aplicación
EXPOSE 3000

# node directo (no npm): npm intenta escribir en ~/.npm, y el compose monta
# el sistema de archivos en solo lectura.
CMD ["node", "dist/main"]