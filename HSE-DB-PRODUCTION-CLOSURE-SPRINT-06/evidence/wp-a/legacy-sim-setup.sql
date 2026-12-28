CREATE TABLE public.users (id integer PRIMARY KEY);
CREATE TABLE public.employee (id bigint PRIMARY KEY);
CREATE TABLE public.hazards (
  id bigserial PRIMARY KEY,
  township varchar(64),
  description text NOT NULL,
  status varchar(24) DEFAULT 'legacy_open',
  legacy_township_code varchar(32),
  legacy_feishu_record_id varchar(64),
  created_at timestamptz DEFAULT now()
);
CREATE TABLE public.grid_inspection_records (
  id bigserial PRIMARY KEY,
  area_team varchar(100),
  legacy_feishu_record_id varchar(64),
  created_at timestamptz DEFAULT now()
);
INSERT INTO public.hazards (township, description, legacy_township_code) VALUES ('宁津镇', 'legacy row 1', 'NZ-01');
INSERT INTO public.grid_inspection_records (area_team, legacy_feishu_record_id) VALUES ('legacy team', 'recLegacy1');
