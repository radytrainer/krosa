-- Migration 1 of 2: 20261224090000_staff_role
-- A user kind for staff accounts created from now on. Alone in its migration: PostgreSQL cannot use
-- a new enum value in the transaction that adds it. Existing rows are not touched.
ALTER TYPE "UserRole" ADD VALUE 'STAFF';
