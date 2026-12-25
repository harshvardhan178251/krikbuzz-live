/**
 * Vercel Postgres DB wrapper
 * Replaces the SQLite/Postgres db.ts with Vercel Postgres SDK
 * 
 * Install: npm i @vercel/postgres
 * Set env: VERCEL_POSTGRES_URL (auto-set by Vercel Postgres)
 */

import { Pool } from 'pg';
import { sql } from '@vercel/postgres';

// Vercel Postgres client - automatically uses VERCEL_POSTGRES_URL
export const vercelClient = sql;

// Simplified query helpers matching the original db.ts interface
export async function query(text: string, params?: any[]) {
  return await vercelClient.query(text, params || []);
}

export async function queryOne(text: string, params?: any[]) {
  const { rows } = await vercelClient.query(text, params || []);
  return rows[0];
}

export async function queryMany(text: string, params?: any[]) {
  const { rows } = await vercelClient.query(text, params || []);
  return rows;
}

export async function execute(text: string, params?: any[]) {
  const { rows } = await vercelClient.query(text, params || []);
  return rows;
}

// Export types compatible with original usage
export type { sql as verifySql };