-- Voice assistant, working the screen (R-013): the visitor's page says at session start which version of the page
-- tools it understands (0 = none: an older page still in a browser's cache). With page tools and a guest, the
-- assistant fills the booking form on the screen and the visitor sends it; otherwise it takes the order by voice.

ALTER TABLE assistant_sessions ADD COLUMN IF NOT EXISTS page_tools SMALLINT NOT NULL DEFAULT 0;
