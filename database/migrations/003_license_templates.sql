CREATE TABLE license_templates (
    kind text NOT NULL CHECK (kind IN ('mp3', 'wav', 'trackout', 'exclusive', 'drumkit')),
    version varchar(80) NOT NULL,
    terms_version varchar(80) NOT NULL,
    title text NOT NULL,
    terms text NOT NULL,
    PRIMARY KEY (kind, version)
);

CREATE TRIGGER immutable_license_template BEFORE UPDATE ON license_templates
    FOR EACH ROW EXECUTE FUNCTION protect_file_version();

INSERT INTO license_templates (kind, version, terms_version, title, terms) VALUES
    ('mp3', 'mp3-edu-v1', 'edu-v1', 'Учебная лицензия MP3',
     'Комплект: один MP3-файл бита. Разрешены прослушивание, учебная работа и демонстрация результата на занятии. Передача исходного файла и коммерческое использование не разрешены.'),
    ('wav', 'wav-edu-v1', 'edu-v1', 'Учебная лицензия WAV',
     'Комплект: один WAV-файл бита. Разрешены учебный монтаж, сведение и демонстрация результата на занятии. Не распространяйте исходный файл. Коммерческое использование не разрешено.'),
    ('trackout', 'trackout-edu-v1', 'edu-v1', 'Учебная лицензия Trackout',
     'Комплект: один ZIP с раздельными WAV-дорожками. Разрешены учебное сведение и изменение дорожек в своём проекте. Не распространяйте исходный архив или дорожки. Коммерческое использование не разрешено.'),
    ('exclusive', 'exclusive-edu-v1', 'edu-v1', 'Учебная лицензия Exclusive',
     'Комплект: один ZIP проекта. В рамках стенда после подтверждённой покупки бит снимается с продажи, а прежние покупки сохраняются. Разрешена учебная работа с проектом. Тестовая покупка не передаёт исключительное право и не разрешает коммерческое использование.'),
    ('drumkit', 'drumkit-edu-v1', 'edu-v1', 'Учебная лицензия драмкита',
     'Комплект: один ZIP драмкита. Разрешено использовать звуки в учебных аранжировках и демонстрировать результат на занятии. Не распространяйте исходные звуки как отдельный набор. Коммерческое использование не разрешено.');

-- Migrate existing demo variants without replacing their files or prices.
UPDATE purchase_variants v
SET terms = t.terms, terms_version = t.terms_version, template_version = t.version
FROM license_templates t
WHERE v.kind = t.kind AND v.template_version = v.kind || '-demo-v1' AND v.terms_version = 'demo-v1';
