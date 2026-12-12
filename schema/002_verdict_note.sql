-- A verdict can now be reached without asking the model at all — because there are
-- no criteria, or because the post carried more image context than the model's
-- window could hold. Those are shown, not hidden, and the decision log needs to be
-- able to say so rather than presenting them as an ordinary "the model said no".
ALTER TABLE verdicts ADD COLUMN note TEXT;
