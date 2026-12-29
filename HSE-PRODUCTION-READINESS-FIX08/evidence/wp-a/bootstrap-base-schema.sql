CREATE TABLE public.users (
  id serial PRIMARY KEY,
  username varchar(64) NOT NULL UNIQUE,
  password_hash varchar(255) NOT NULL,
  real_name varchar(100),
  role varchar(64) NOT NULL DEFAULT 'viewer',
  department varchar(100),
  phone varchar(32),
  email varchar(128),
  avatar text,
  is_active boolean NOT NULL DEFAULT true,
  employee_id bigint,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.employee (
  id bigserial PRIMARY KEY,
  name varchar(100),
  employee_code varchar(64),
  is_deleted boolean NOT NULL DEFAULT false,
  town varchar(64),
  department varchar(100),
  position varchar(100),
  phone varchar(32),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.users ADD CONSTRAINT fk_users_employee FOREIGN KEY (employee_id) REFERENCES public.employee(id);
CREATE TABLE public.login_attempts (
  id bigserial PRIMARY KEY,
  username varchar(64),
  ip_address varchar(64),
  success boolean NOT NULL DEFAULT false,
  attempt_time timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.token_blacklist (
  token_jti varchar(128) PRIMARY KEY,
  user_id integer,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);