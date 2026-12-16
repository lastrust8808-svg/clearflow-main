// Evaluate before route/service imports create database pools.
import dotenv from 'dotenv';
if (process.env.CLEARFLOW_ISOLATED_STAGING !== 'true') {
  dotenv.config({ path: '.env.local' });
  dotenv.config();
}
