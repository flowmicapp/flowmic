// Units of measure: one line is one unit, in every language at once. A word may
// stand on several lines (pound: weight or money); two units differ only when
// no line holds both. "~word" counts only right after a number, because it
// means something else elsewhere (克 in 克服, second in "the second time").
// Japanese and Korean words all need the number. 千克 千米 千瓦 also stand with the
// small unit: 五千米 is 5000 米 as much as 5 千米.
export const UNITS = `
微克 microgram* mikrogramm* microgramme* microgramo* микрограмм* ~mcg ~ug ~µg ~マイクログラム ~마이크로그램
毫克 milligram* milligramm* miligramo* миллиграмм* ~mg ~мг ~ミリグラム ~밀리그램
~克 ~公克 ~千克 ~gram ~grams ~gramme ~grammes ~gramm ~gramo ~gramos ~грамм ~грамма ~граммов ~g ~г ~グラム ~그램 ~그람
公斤 千克 kilogram* kilogramm* kilogramo* килограмм* ~kilo ~kilos ~кило ~kg ~кг ~キログラム ~キロ ~킬로그램 ~킬로
~斤 市斤
~吨 ~ton ~tons ~tonne ~tonnen ~tonnes ~tonelada ~toneladas ~тонн ~тонна ~тонны ~t ~トン ~톤
~磅 ~pound ~pounds ~lb ~lbs ~libra ~libras ~фунт ~фунта ~фунтов ~ポンド ~파운드
盎司 ~ounce ~ounces ~oz ~onza ~onzas ~унция ~унции ~унций ~オンス ~온스
毫升 立方厘米 ~cc ~cm3 milliliter* millilitre* mililitro* миллилитр* ~ml ~мл ~ミリリットル ~밀리리터
~升 ~公升 ~liter ~liters ~litre ~litres ~litern ~litro ~litros ~литр ~литра ~литров ~l ~л ~リットル ~리터
加仑 ~gallon ~gallons ~галлон* ~galon ~galones ~ガロン ~갤런
毫米 millimet* milimetro* миллиметр* ~mm ~мм ~ミリ ~ミリメートル ~밀리 ~밀리미터
厘米 ~公分 centimet* zentimet* centimetro* сантиметр* ~cm ~см ~センチ ~センチメートル ~센티 ~센티미터
~米 ~公尺 ~千米 ~meter ~meters ~metre ~metres ~metern ~metro ~metros ~метр ~метра ~метров ~m ~м ~メートル ~미터
公里 ~千米 kilomet* kilometro* километр* ~km ~км ~キロメートル ~キロ ~킬로미터 ~킬로
~里
英里 ~mile ~miles ~milla ~millas ~meile ~meilen ~миля ~мили ~миль ~マイル ~마일
英寸 ~inch ~inches ~zoll ~pouce ~pouces ~pulgada ~pulgadas ~дюйм ~дюйма ~дюймов ~インチ ~인치
英尺 ~foot ~feet ~ft ~pied ~pieds ~pies ~фут ~фута ~футов ~フィート ~피트
平方米 平米 ~平方 ~m2 ~平方メートル ~平米 ~제곱미터 ~평방미터
立方米 ~立方 ~m3 кубометр* ~立方メートル ~立米 ~세제곱미터 ~입방미터
平方公里 平方千米 ~km2 ~平方キロメートル ~平方キロ ~제곱킬로미터 ~평방킬로미터
立方公里 立方千米 ~km3 ~立方キロメートル ~세제곱킬로미터
平方厘米 ~cm2 ~平方センチメートル ~平方センチ ~제곱센티미터
立方厘米 ~cm3 ~cc ~立方センチメートル ~立方センチ ~세제곱센티미터
平方毫米 ~mm2 ~平方ミリメートル ~平方ミリ ~제곱밀리미터
立方毫米 ~mm3 ~立方ミリメートル ~세제곱밀리미터
~亩 ~畝
公顷 hectare* hektar* hectarea* гектар* ~ヘクタール ~헥타르
~码 ~yard ~yards ~yd ~ярд ~ярда ~ярдов ~ヤード ~야드
纳秒 nanosecond* nanosekunde* nanoseconde* nanosegundo* наносекунд* ~ns ~нс ~ナノ秒 ~나노초
微秒 microsecond* mikrosekunde* microseconde* microsegundo* микросекунд* ~us ~µs ~мкс ~マイクロ秒 ~마이크로초
毫秒 millisecond* millisekunde* milliseconde* milisegundo* миллисекунд* ~ms ~мс ~ミリ秒 ~밀리초
~秒 秒钟 ~second ~seconds ~sec ~secs ~sekunde ~sekunden ~seconde ~secondes ~segundo ~segundos секунд* ~s ~초
分钟 ~分 minute* minuten minuto* минут* ~min ~mins ~мин ~분
小时 钟头 hour* ~stunde ~stunden ~heure ~heures ~hora ~horas ~час ~часа ~часов ~h ~hr ~hrs ~ч ~時間 ~시간
点钟 ~o'clock ~uhr ~heure ~heures ~час ~часа ~часов ~時 ~시
~天 ~日 ~号 ~day ~days ~tag ~tage ~tagen ~jour ~jours ~dia ~dias ~день ~дня ~дней ~日間 ~일
~周 ~星期 ~礼拜 ~week ~weeks ~woche ~wochen ~semaine ~semaines ~semana ~semanas ~недел* ~週 ~週間 ~주
~月 ~month ~months ~monat ~monate ~monaten ~mois ~mes ~meses ~месяц ~месяца ~месяцев ~ヶ月 ~か月 ~カ月 ~ヵ月 ~개월 ~월 ~달
季度 ~quarter ~quarters ~quartal ~quartale ~trimestre ~trimestres ~квартал ~квартала ~кварталов ~四半期 ~분기
~年 ~year ~years ~jahr ~jahre ~jahren ~an ~ans ~annee ~annees ~ano ~anos ~год ~года ~лет ~년
~元 ~块 ~块钱 人民币 ~yuan ~rmb ~cny ~юан* ~위안 ¥
~角 ~角钱 ~毛 ~毛钱
~分 ~分钱 ~美分 ~欧分 ~cent ~cents ~pence ~копе*
日元 ~yen ~jpy ~иен* ~円 ~엔 ¥
美元 美金 ~dollar ~dollars ~usd ~доллар* ~dolar ~dolares ~ドル ~달러 $
欧元 ~euro ~euros ~eur ~евро ~ユーロ ~유로 €
英镑 ~pound ~pounds ~gbp ~pfund ~livre ~livres ~libra ~libras ~фунт ~фунта ~фунтов ~ポンド ~파운드 £
港币 港元 ~hkd
台币 新台币 ~twd
韩元 ~krw ~ウォン ~원 ₩
卢布 ~ruble ~rubles ~rubel ~rublo ~rublos ~rouble ~roubles ~рубл* ~ルーブル ~루블 ₽
~kb kilobyte* ~кб
~兆 ~mb megabyte* ~мб ~メガ ~메가 ~m
~gb gigabyte* ~гб ~ギガ ~기가 ~g
~tb terabyte* ~тб ~t
摄氏度 ~celsius ~цельси* ~摂氏 ~섭씨
华氏度 ~fahrenheit ~фаренгейт* ~華氏 ~화씨
赫兹 ~赫 ~hz ~hertz ~гц ~ヘルツ ~헤르츠
千赫 千赫兹 ~khz ~kilohertz ~кгц ~キロヘルツ ~킬로헤르츠
兆赫 兆赫兹 ~mhz ~megahertz ~мгц ~メガヘルツ ~메가헤르츠
吉赫 吉赫兹 ~ghz ~gigahertz ~ггц ~ギガヘルツ ~기가헤르츠
~卡 ~卡路里 ~cal ~calorie ~calories ~kalorien ~calorias ~калори* ~カロリー ~칼로리
千卡 大卡 ~kcal ~kilocalories ~kilokalorien ~ккал ~キロカロリー ~킬로칼로리
~伏 ~伏特 ~千伏 ~volt ~volts ~вольт* ~v ~ボルト ~볼트
千伏 ~kv ~kilovolt*
毫伏 ~mv ~millivolt*
~安 ~安培 ~amp ~amps ~ampere* ~ампер* ~アンペア ~암페어
毫安 毫安时 ~ma ~mah ~milliamp*
~帕 ~帕斯卡 ~千帕 ~兆帕 ~pascal*
千帕 ~kpa
兆帕 ~mpa
~瓦 ~千瓦 ~watt ~watts ~ватт* ~w
千瓦 kilowatt* киловатт* ~kw
兆瓦 megawatt* мегаватт* ~mw
`;
