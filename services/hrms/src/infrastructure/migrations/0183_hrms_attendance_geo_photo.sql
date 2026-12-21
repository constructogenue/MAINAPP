-- Add selfie photo and GPS geolocation columns to hrms.attendance_logs
-- for mobile/web Punch In and Punch Out verification.

ALTER TABLE hrms.attendance_logs
  ADD COLUMN IF NOT EXISTS check_in_lat        double precision,
  ADD COLUMN IF NOT EXISTS check_in_lng        double precision,
  ADD COLUMN IF NOT EXISTS check_in_accuracy_m double precision,
  ADD COLUMN IF NOT EXISTS check_in_location   text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS check_in_photo      text,
  ADD COLUMN IF NOT EXISTS check_out_lat       double precision,
  ADD COLUMN IF NOT EXISTS check_out_lng       double precision,
  ADD COLUMN IF NOT EXISTS check_out_accuracy_m double precision,
  ADD COLUMN IF NOT EXISTS check_out_location  text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS check_out_photo     text;
