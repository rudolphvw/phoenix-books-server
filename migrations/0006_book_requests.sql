-- Phoenix Books API: member book requests and catalogue discovery indexes.
-- Additive only: no existing table or row is changed. Times are integer ms (UTC).

-- A listener asks for a title to be added to the shared library. Requests are private to
-- the requesting member and to admins; other members never see them.
CREATE TABLE book_requests (
  id          TEXT PRIMARY KEY,                    -- req_...
  member_id   TEXT NOT NULL REFERENCES members (id),
  title       TEXT NOT NULL,
  author      TEXT NOT NULL DEFAULT '',
  note        TEXT NOT NULL DEFAULT '',            -- requester's free text
  -- Normalised "title|author" (trimmed, lower-cased, inner whitespace collapsed). Stops one
  -- member holding the same active request twice; never shown to anyone.
  dedupe_key  TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('open', 'planned', 'added', 'declined', 'withdrawn')),
  admin_note  TEXT NOT NULL DEFAULT '',            -- admin's reply, shown to the requester
  book_id     TEXT REFERENCES books (id),          -- the catalogue book that fulfilled it, if any
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  resolved_at INTEGER                              -- set when status leaves open/planned
);
CREATE INDEX book_requests_member ON book_requests (member_id, created_at);
CREATE INDEX book_requests_status ON book_requests (status, created_at);
CREATE UNIQUE INDEX book_requests_one_active ON book_requests (member_id, dedupe_key) WHERE status IN ('open', 'planned');

-- Discovery: newest-first and by-author listings of published books.
CREATE INDEX books_status_published ON books (status, published_at);
CREATE INDEX books_status_author ON books (status, author COLLATE NOCASE);
