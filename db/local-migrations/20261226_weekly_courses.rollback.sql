-- Only before activation. After activation use roll-forward, preserving all records.
BEGIN;
LOCK TABLE weekly_courses, weekly_course_migration, class_slots IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM weekly_course_migration)
    OR EXISTS (SELECT 1 FROM weekly_courses)
    OR EXISTS (SELECT 1 FROM class_slots WHERE manual_slot OR weekly_course_id IS NOT NULL OR course_end_date IS NOT NULL) THEN
    RAISE EXCEPTION 'Weekly courses already in use. Keep the schema and roll forward.';
  END IF;
END $$;
ALTER TABLE class_slots DROP COLUMN manual_slot, DROP COLUMN weekly_course_id, DROP COLUMN course_end_date;
DROP TABLE weekly_course_migration, weekly_courses;
COMMIT;
