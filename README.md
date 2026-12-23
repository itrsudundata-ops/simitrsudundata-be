# SIMITA Backend

NestJS API for SIMITA, using Prisma, MySQL/MariaDB, and Socket.IO. The shared
types and utilities are included in `packages/shared`.

## Requirements

- Node.js 20 or newer
- MySQL or MariaDB

## Setup

```sh
npm install
```

Copy `.env.example` to `.env` and set the database connection and production
secrets. Do not commit `.env` or encryption keys.

## Run

```sh
npm run dev
```

The API listens on port `3001` by default. To build and start it:

```sh
npm run build
npm start
```

The frontend is maintained separately in the
[simitrsudundata-fe repository](https://github.com/itrsudundata-ops/simitrsudundata-fe).
