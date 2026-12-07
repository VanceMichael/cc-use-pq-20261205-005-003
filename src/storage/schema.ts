export const VERSION = 2;

export const SCHEMA = `
CREATE TABLE operators (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    region TEXT NOT NULL CHECK(region IN ('GD','HK','MO')),
    currency TEXT NOT NULL CHECK(currency IN ('CNY','HKD','MOP'))
) STRICT;
CREATE TABLE stations (
    id TEXT PRIMARY KEY,
    operator_id TEXT NOT NULL REFERENCES operators(id),
    region TEXT NOT NULL CHECK(region IN ('GD','HK','MO')),
    mode TEXT NOT NULL CHECK(mode IN ('online','return_only','closed')),
    name TEXT NOT NULL,
    slots INTEGER NOT NULL CHECK(slots BETWEEN 1 AND 64)
) STRICT;
CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES operators(id),
    model TEXT NOT NULL,
    condition TEXT NOT NULL CHECK(condition IN ('good','damaged'))
) STRICT;
CREATE TABLE slots (
    station_id TEXT NOT NULL REFERENCES stations(id),
    number INTEGER NOT NULL CHECK(number BETWEEN 1 AND 64),
    state TEXT NOT NULL CHECK(state IN ('empty','ready','quarantine')),
    device_id TEXT UNIQUE REFERENCES devices(id),
    CHECK((state='empty') = (device_id IS NULL)),
    PRIMARY KEY(station_id,number)
) STRICT;
CREATE TABLE agreements (
    id TEXT PRIMARY KEY,
    origin TEXT NOT NULL REFERENCES operators(id),
    host TEXT NOT NULL REFERENCES operators(id),
    host_region TEXT NOT NULL CHECK(host_region IN ('GD','HK','MO')),
    effective_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL,
    host_fee INTEGER NOT NULL CHECK(host_fee>=0),
    honor_until INTEGER NOT NULL,
    CHECK(origin!=host AND effective_at<ends_at AND ends_at<=honor_until)
) STRICT;
CREATE INDEX agreement_direction ON agreements(origin,host,host_region,effective_at);
CREATE TABLE rates (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    target TEXT NOT NULL,
    starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL,
    numerator INTEGER NOT NULL CHECK(numerator>0),
    denominator INTEGER NOT NULL CHECK(denominator>0),
    CHECK(source!=target AND starts_at<ends_at)
) STRICT;
CREATE INDEX rate_direction ON rates(source,target,starts_at);
CREATE TABLE tariffs (
    id TEXT PRIMARY KEY,
    operator_id TEXT NOT NULL REFERENCES operators(id),
    currency TEXT NOT NULL,
    starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL,
    grace_minutes INTEGER NOT NULL CHECK(grace_minutes>=0),
    step_minutes INTEGER NOT NULL CHECK(step_minutes>0),
    step_fee INTEGER NOT NULL CHECK(step_fee>0),
    daily_cap INTEGER NOT NULL,
    total_cap INTEGER NOT NULL,
    CHECK(starts_at<ends_at AND step_fee<=daily_cap AND daily_cap<=total_cap)
) STRICT;
CREATE INDEX tariff_period ON tariffs(operator_id,starts_at);
CREATE TABLE rentals (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES devices(id),
    origin_id TEXT NOT NULL REFERENCES operators(id),
    station_id TEXT NOT NULL REFERENCES stations(id),
    started_at INTEGER NOT NULL,
    tariff_json TEXT NOT NULL CHECK(json_valid(tariff_json)),
    promises_json TEXT NOT NULL CHECK(json_valid(promises_json))
) STRICT;
CREATE INDEX customer_rentals ON rentals(customer_id,started_at);
CREATE INDEX originated_rentals ON rentals(origin_id,started_at);
CREATE TABLE returns (
    id TEXT PRIMARY KEY,
    rental_id TEXT NOT NULL UNIQUE REFERENCES rentals(id),
    device_id TEXT NOT NULL REFERENCES devices(id),
    station_id TEXT NOT NULL REFERENCES stations(id),
    host_id TEXT NOT NULL REFERENCES operators(id),
    slot INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    damage INTEGER NOT NULL CHECK(damage IN (0,1)),
    agreement_json TEXT CHECK(agreement_json IS NULL OR json_valid(agreement_json)),
    FOREIGN KEY(station_id,slot) REFERENCES slots(station_id,number)
) STRICT;
CREATE TABLE invoices (
    rental_id TEXT PRIMARY KEY REFERENCES returns(rental_id),
    charge_json TEXT NOT NULL CHECK(json_valid(charge_json)),
    receipt TEXT UNIQUE,
    collected_at INTEGER,
    collected INTEGER NOT NULL CHECK(collected>=0),
    refunded INTEGER NOT NULL CHECK(refunded>=0 AND refunded<=collected),
    changed_at INTEGER NOT NULL
) STRICT;
CREATE TABLE statements (
    id TEXT PRIMARY KEY,
    origin_id TEXT NOT NULL REFERENCES operators(id),
    host_id TEXT NOT NULL REFERENCES operators(id),
    currency TEXT NOT NULL,
    period_start INTEGER NOT NULL,
    period_end INTEGER NOT NULL,
    total INTEGER NOT NULL CHECK(total>=0),
    created_at INTEGER NOT NULL,
    ack_at INTEGER,
    CHECK(period_end>period_start AND created_at>=period_end AND (ack_at IS NULL OR ack_at>=created_at))
) STRICT;
CREATE TABLE accruals (
    rental_id TEXT PRIMARY KEY REFERENCES rentals(id),
    return_id TEXT NOT NULL UNIQUE REFERENCES returns(id),
    origin_id TEXT NOT NULL REFERENCES operators(id),
    host_id TEXT NOT NULL REFERENCES operators(id),
    earned_at INTEGER NOT NULL,
    source_fee INTEGER NOT NULL CHECK(source_fee>=0),
    source_currency TEXT NOT NULL,
    currency TEXT NOT NULL,
    fee INTEGER CHECK(fee>=0),
    rate_json TEXT CHECK(rate_json IS NULL OR json_valid(rate_json)),
    statement_id TEXT REFERENCES statements(id)
) STRICT;
CREATE INDEX accrual_period ON accruals(origin_id,host_id,earned_at);
CREATE INDEX statement_members ON accruals(statement_id);
CREATE TABLE claims (
    id TEXT PRIMARY KEY,
    rental_id TEXT NOT NULL REFERENCES rentals(id),
    customer_id TEXT NOT NULL,
    category TEXT NOT NULL CHECK(category IN ('charge','condition','recognition')),
    submitted_at INTEGER NOT NULL,
    description TEXT NOT NULL,
    return_id TEXT NOT NULL REFERENCES returns(id),
    net_at_open INTEGER NOT NULL CHECK(net_at_open>=0),
    decision TEXT CHECK(decision IN ('declined','refund')),
    resolution TEXT,
    amount INTEGER NOT NULL DEFAULT 0 CHECK(amount>=0),
    resolved_at INTEGER,
    CHECK((decision IS NULL) = (resolved_at IS NULL))
) STRICT;
CREATE UNIQUE INDEX open_claim_class ON claims(rental_id,category) WHERE decision IS NULL;
CREATE TABLE refunds (
    complaint_id TEXT PRIMARY KEY REFERENCES claims(id),
    rental_id TEXT NOT NULL REFERENCES invoices(rental_id),
    amount INTEGER NOT NULL CHECK(amount>0),
    at INTEGER NOT NULL
) STRICT;
CREATE TABLE transfers (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES devices(id),
    from_station TEXT NOT NULL REFERENCES stations(id),
    from_slot INTEGER NOT NULL,
    destination TEXT NOT NULL REFERENCES stations(id),
    owner_id TEXT NOT NULL REFERENCES operators(id),
    status TEXT NOT NULL CHECK(status IN ('requested','transit','received','cancelled')),
    requested_at INTEGER NOT NULL,
    handed_at INTEGER,
    received_at INTEGER,
    received_slot INTEGER,
    note TEXT,
    CHECK((received_at IS NULL) = (received_slot IS NULL)),
    FOREIGN KEY(from_station,from_slot) REFERENCES slots(station_id,number),
    FOREIGN KEY(destination,received_slot) REFERENCES slots(station_id,number)
) STRICT;
CREATE UNIQUE INDEX active_transfer_device ON transfers(device_id) WHERE status IN ('requested','transit');
CREATE INDEX transfer_inbox ON transfers(destination,status,requested_at);
CREATE TABLE request_results (
    principal TEXT NOT NULL,
    operation TEXT NOT NULL,
    key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    response_json TEXT NOT NULL CHECK(json_valid(response_json)),
    PRIMARY KEY(principal,operation,key)
) STRICT;
CREATE TABLE activity (
    sequence INTEGER PRIMARY KEY,
    principal TEXT NOT NULL,
    operation TEXT NOT NULL,
    subject TEXT NOT NULL,
    at INTEGER NOT NULL,
    facts_json TEXT NOT NULL CHECK(json_valid(facts_json))
) STRICT;
CREATE INDEX activity_by_subject ON activity(subject,sequence);
CREATE TABLE direction_suspensions (
    id TEXT PRIMARY KEY,
    origin TEXT NOT NULL REFERENCES operators(id),
    host TEXT NOT NULL REFERENCES operators(id),
    host_region TEXT NOT NULL CHECK(host_region IN ('GD','HK','MO')),
    starts_at INTEGER NOT NULL,
    resume_at INTEGER,
    note TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    CHECK(origin!=host AND (resume_at IS NULL OR (resume_at>starts_at AND resume_at-starts_at<=30*86400000)))
) STRICT;
CREATE INDEX suspension_direction ON direction_suspensions(origin,host,host_region,starts_at);
CREATE TABLE arrival_reports (
    id TEXT PRIMARY KEY,
    rental_id TEXT NOT NULL REFERENCES rentals(id),
    station_id TEXT NOT NULL REFERENCES stations(id),
    arrived_at INTEGER NOT NULL,
    note TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(rental_id,station_id,arrived_at)
) STRICT;
CREATE INDEX arrival_rental ON arrival_reports(rental_id,arrived_at);
`;
