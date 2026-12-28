--
-- PostgreSQL database dump
--

\restrict 3qYUdgsKgL5nSv7XZV6wTUCa933flPdjNMce0NMxCepy5JrF2CPdBMPw4eK7xeg

-- Dumped from database version 17.10
-- Dumped by pg_dump version 17.10

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: employee; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.employee (
    id bigint NOT NULL,
    employee_code character varying(32),
    id_card character varying(128),
    name character varying(64) NOT NULL,
    gender character varying(8),
    birth_date date,
    phone character varying(64),
    person_category character varying(32),
    person_type character varying(32),
    is_public_welfare boolean DEFAULT false,
    tenant_id bigint DEFAULT 1,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    is_deleted boolean DEFAULT false,
    id_card_hash character varying(64),
    phone_hash character varying(64),
    id_address character varying(256),
    employment_relation character varying(40),
    leave_date date,
    direct_supervisor character varying(50),
    roster_department character varying(255),
    roster_position character varying(255),
    roster_work_area character varying(255),
    employment_relationship_status character varying(50)
);


--
-- Name: TABLE employee; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.employee IS '员工主表 - 纯身份数据(无age, 无组织关联字段)';


--
-- Name: COLUMN employee.person_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.employee.person_type IS '人员类型: 生产人员/管理人员/技术人员/辅助人员 (不含驾驶员)';


--
-- Name: COLUMN employee.id_card_hash; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.employee.id_card_hash IS '身份证号 HMAC-SHA256 哈希值（确定性，用于唯一性校验；与加密列id_card配合使用）';


--
-- Name: COLUMN employee.phone_hash; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.employee.phone_hash IS '手机号 HMAC-SHA256 哈希值（确定性，用于唯一性校验）';


--
-- Name: COLUMN employee.id_address; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.employee.id_address IS '身份证地址';


--
-- Name: COLUMN employee.employment_relationship_status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.employee.employment_relationship_status IS '用工关系状态：正式工/劳务派遣/业务外包/实习/退休返聘/临时用工/其他（NULL=未登记）';


--
-- Name: employee_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.employee_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: employee_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.employee_id_seq OWNED BY public.employee.id;


--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id integer NOT NULL,
    username character varying(50) NOT NULL,
    password_hash character varying(255) NOT NULL,
    real_name character varying(100),
    role character varying(20) DEFAULT 'viewer'::character varying NOT NULL,
    department character varying(100),
    phone character varying(20),
    email character varying(100),
    avatar text,
    is_active boolean DEFAULT true NOT NULL,
    last_login_at timestamp without time zone,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    visual_layout jsonb,
    menu_order jsonb,
    employee_id bigint,
    must_change_password boolean DEFAULT false NOT NULL
);


--
-- Name: TABLE users; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.users IS '系统用户表';


--
-- Name: COLUMN users.role; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.users.role IS '角色：admin / manager / viewer';


--
-- Name: COLUMN users.visual_layout; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.users.visual_layout IS '用户可视化工作台布局配置,格式: { columns, cellHeight, widgets: [...] }';


--
-- Name: COLUMN users.menu_order; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.users.menu_order IS '用户自定义菜单排序,格式: [{"path":"/hse/dashboard","order":0},...]';


--
-- Name: users_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.users_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: users_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.users_id_seq OWNED BY public.users.id;


--
-- Name: employee id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.employee ALTER COLUMN id SET DEFAULT nextval('public.employee_id_seq'::regclass);


--
-- Name: users id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users ALTER COLUMN id SET DEFAULT nextval('public.users_id_seq'::regclass);


--
-- Name: employee employee_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.employee
    ADD CONSTRAINT employee_pkey PRIMARY KEY (id);


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);


--
-- Name: users users_username_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_username_key UNIQUE (username);


--
-- Name: idx_employee_category; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_employee_category ON public.employee USING btree (person_category) WHERE (is_deleted = false);


--
-- Name: idx_employee_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_employee_name ON public.employee USING btree (name) WHERE (is_deleted = false);


--
-- Name: idx_employee_tenant; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_employee_tenant ON public.employee USING btree (tenant_id) WHERE (is_deleted = false);


--
-- Name: idx_employee_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_employee_type ON public.employee USING btree (person_type) WHERE (is_deleted = false);


--
-- Name: idx_users_role; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_users_role ON public.users USING btree (role);


--
-- Name: idx_users_username; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_users_username ON public.users USING btree (username);


--
-- Name: idx_users_visual_layout; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_users_visual_layout ON public.users USING gin (visual_layout);


--
-- Name: uk_employee_code; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uk_employee_code ON public.employee USING btree (employee_code) WHERE ((employee_code IS NOT NULL) AND (is_deleted = false));


--
-- Name: uk_employee_idcard; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uk_employee_idcard ON public.employee USING btree (id_card) WHERE ((id_card IS NOT NULL) AND (is_deleted = false));


--
-- Name: uk_employee_idcard_hash; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uk_employee_idcard_hash ON public.employee USING btree (id_card_hash) WHERE ((id_card_hash IS NOT NULL) AND (is_deleted = false));


--
-- Name: uk_employee_phone_hash; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uk_employee_phone_hash ON public.employee USING btree (phone_hash) WHERE ((phone_hash IS NOT NULL) AND (is_deleted = false));


--
-- Name: ux_users_employee_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX ux_users_employee_id ON public.users USING btree (employee_id) WHERE (employee_id IS NOT NULL);


--
-- PostgreSQL database dump complete
--

\unrestrict 3qYUdgsKgL5nSv7XZV6wTUCa933flPdjNMce0NMxCepy5JrF2CPdBMPw4eK7xeg

