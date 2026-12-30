// Words that say opposite things, for the polish check (04 §3.3-d, block of
// 2026-12-28; read by stt-polish-guard-opposites.ts). The units of measure are
// in stt-polish-guard-units-data.ts.
//
// One line is one group; "/" separates its sides. A word of one side written
// where a word of another side was said is a change of meaning, never a repair
// of the hearing. Words of the same side may replace each other: this list has
// no opinion on them. Most groups have two sides; a permission has three
// (allowed, forbidden, required).
//
// A pair stays off the list when a right polish may swap the two (owner's
// executor and an independent reviewer went through every line, 2026-12-28):
// other meanings of the word (German ein, Spanish cerro), prepositions a grammar
// repair changes (für / gegen), two ways to say one thing (you sent me / I
// received; 不准 / 不允许), a word that hides in others (切り in 締め切り). A good
// polish thrown away happens to somebody every day; a wrong opposite is rare.
//
// How a word is matched:
//   zh ja ko    anywhere in the text, the longest word at each place first;
//               Chinese is written simplified here, the text is folded to it.
//               "^word" (Korean) only where a word begins: 켜, not 시켜. A line with one
//               side says nothing, it only keeps a shorter word from being read (꺼내, not 꺼).
//   the others  whole words, lower case, accents off (Latin letters), ё as е;
//               "word*" stands for every word that begins so.
//
// What must not be on it: two sides that really sound the same (买 / 卖 mai,
// 授 / 受 shou, 陕西 / 山西), because there the change may be the repair; the
// test reads every Chinese pair for that. And pairs a correct grammar repair
// swaps (German auf Hause -> zu Hause).

export const OPPOSITES: Readonly<Record<string, string>> = {
  zh: `
增加 增长 增多 增大 上升 上涨 提高 提升 升高 涨价 加大 / 减少 下降 下跌 降低 缩减 减小 缩小 回落 降价 下滑
扩大 扩张 放大 / 缩小 收缩 缩减
加快 加速 / 减慢 放慢 减速
增强 加强 加重 / 减弱 削弱 减轻
收紧 / 放松 放宽
升级 / 降级
升温 / 降温
加薪 涨薪 / 降薪 减薪
允许 准许 许可 批准 同意 / 禁止 严禁 不准 不许 不允许 不准许 不许可 不同意 不批准 / 必须 务必
同意 批准 通过 赞成 赞同 支持 接受 认可 / 拒绝 驳回 否决 反对 抗议
接受 接收 / 拒绝 拒收
肯定 / 否定
承认 / 否认
支持 / 反对 制止
重要 主要 / 次要
喜欢 喜爱 / 讨厌 厌恶
表扬 称赞 / 批评 责备
打开 开启 启用 启动 开通 接通 激活 / 关闭 关掉 关上 停用 禁用 关停 切断
开始 启动 开工 开场 / 结束 停止 终止 完结 收工 散场
继续 恢复 / 停止 暂停 中断 终止 取消
连接 连上 接上 / 断开 断掉
登录 登入 上线 / 退出 登出 注销 下线
上架 / 下架
安装 / 卸载
添加 增加 新增 追加 加上 加入 / 删除 删掉 删减 清除 去掉 去除 移除 减去
保留 保存 留下 / 删除 删掉 丢弃 清除
加入 / 退出
上传 / 下载
导入 / 导出
输入 / 输出
进入 / 退出 离开
入口 / 出口
进口 / 出口
锁定 上锁 / 解锁 开锁
加密 / 解密
冻结 / 解冻
绑定 / 解绑
订阅 / 退订
关注 / 取关
显示 展示 / 隐藏
展开 / 收起 折叠
公开 / 保密 私密 隐藏
收入 进账 / 支出 开支 开销
盈利 赚钱 / 亏损 亏钱 赔钱
盈余 / 赤字 亏空
买入 购入 / 卖出 抛售
购买 采购 / 出售 销售 售卖
客户 / 供应商
老师 / 学生
借入 借进 / 借出 贷出
存款 存钱 存入 充值 / 取款 取钱 取出 提现
转入 汇入 / 转出 汇出
入库 / 出库
入院 住院 / 出院
健康 / 生病 患病
出生 诞生 / 去世 死亡
结婚 / 离婚
主机 / 备机
生产环境 生产 / 测试环境 测试
入职 / 离职 辞职
录用 聘用 雇用 / 解雇 辞退 开除
上班 / 下班
应收 / 应付
借方 / 贷方
资产 / 负债
债权 / 债务
甲方 / 乙方
原告 / 被告
房东 / 租客 房客
雇主 / 雇员
成功 / 失败
胜利 获胜 赢了 / 失败 战败 输了
合格 达标 / 不合格 不达标
正常 / 异常
正确 / 错误
有效 / 无效 失效
合法 / 非法 违法
安全 / 危险
有利 / 不利
优点 长处 / 缺点 短处
优势 / 劣势
利好 / 利空
乐观 / 悲观
积极 / 消极
主动 / 被动
阳性 / 阴性
良性 / 恶性
有罪 / 无罪
有限 / 无限
可用 / 不可用
可选 选填 / 必选 必填 必须
自动 / 手动
最大 最高 最多 上限 / 最小 最低 最少 下限
最好 / 最差 最坏
至少 / 至多 最多
以上 / 以下
高于 大于 多于 超过 / 低于 小于 少于 不足
之前 以前 / 之后 以后
提前 提早 / 推迟 延后 延迟 延期
早上 早晨 上午 / 晚上 傍晚 下午
白天 / 夜里 夜晚 晚上
饭前 / 饭后
课前 / 课后
售前 / 售后
最早 / 最晚
第一个 首个 / 最后一个
左边 左侧 左面 左手 / 右边 右侧 右面 右手
左转 / 右转
上面 上方 上边 / 下面 下方 下边
前面 前方 前边 / 后面 后方 后边
里面 内部 里边 / 外面 外部 外边
正面 / 反面 背面
顶部 / 底部
开头 / 结尾 末尾
国内 境内 / 国外 境外 海外
对内 / 对外
横向 / 纵向
水平 / 垂直
顺时针 / 逆时针
正向 / 反向
升序 / 降序
奇数 / 偶数
东边 东部 东侧 / 西边 西部 西侧
南边 南部 南侧 / 北边 北部 北侧
高血压 / 低血压
高血糖 / 低血糖
高烧 / 低烧
男性 男士 男人 男孩 / 女性 女士 女人 女孩
先生 / 女士 太太 小姐
叔叔 / 舅舅
爸爸 父亲 / 妈妈 母亲
爷爷 / 奶奶
丈夫 老公 / 妻子 老婆
儿子 / 女儿
哥哥 弟弟 / 姐姐 妹妹
哥哥 姐姐 / 弟弟 妹妹
容易 简单 / 困难 复杂
便宜 / 昂贵 很贵
热水 / 冷水 凉水
真的 / 假的
一样 相同 / 不同
白班 / 夜班
线上 / 线下
全部 所有 / 部分
涨停 / 跌停
顺差 / 逆差
`,
  ja: `
増加 増やし 増やす 増やせ 増え 増大 上昇 値上げ 引き上げ / 減少 減らし 減らす 減らせ 減り 減る 減っ 下降 低下 値下げ 引き下げ 下落
拡大 / 縮小
強化 / 弱化
加速 / 減速
許可 許す 許し 認め 承認 同意 / 禁止 禁じ 拒否 却下 断り 断っ / 必須
承認 賛成 受け入れ 受諾 / 却下 反対 拒否 拒絶 否認
賛成 / 反対
肯定 / 否定
開け 開い 開く 開き 開放 / 閉め 閉じ 閉ま 閉鎖
つけ 点け 点灯 / 消し 消す 消せ 消灯
オン / オフ
有効 / 無効
開始 始め 始ま スタート 起動 / 終了 終わ 停止 止め 終え
続け 継続 再開 / 止め 停止 中止 中断
接続 つなぎ 繋ぎ つない 繋い / 切断
ログイン / ログアウト
インストール / アンインストール
追加 加え / 削除 除き 除い 取り除
保存 残し 残す / 削除 消し 消す 破棄
アップロード / ダウンロード
インポート / エクスポート
入力 / 出力
入口 / 出口
入金 / 出金
入荷 / 出荷
入社 入会 入院 入学 / 退社 退会 退院 退学
採用 / 解雇 不採用
輸入 / 輸出
収入 / 支出
黒字 / 赤字
利益 / 損失
資産 / 負債
購入 買う 買っ / 販売 売却 売る 売っ
送信 発信 / 受信 着信
ロック / アンロック ロック解除
暗号化 / 復号
表示 / 非表示 隠し 隠す
公開 / 非公開
登録 / 解除 抹消 退会
成功 / 失敗
勝ち 勝つ 勝っ 勝利 / 負け 敗北
合格 / 不合格
正常 / 異常
正しい 正しく / 間違 誤っ 誤り
安全 / 危険
合法 / 違法
有利 / 不利
長所 / 短所
陽性 / 陰性
良性 / 悪性
必須 / 任意
自動 / 手動
最大 最高 上限 / 最小 最低 下限
最多 / 最少
以上 超え 超過 / 以下 未満
以前 前に / 以後 以降 後に
食前 / 食後
午前 / 午後
朝 / 夜 夕方
早い 早く 早め / 遅い 遅く 遅め
早い 速い / 遅い
最初 / 最後
左 / 右
上手 / 下手
国内 / 国外 海外
内側 内部 中に / 外側 外部 外に
高い 高く / 低い 低く 安い 安く
多い 多く / 少な
大きい 大きく 大き / 小さい 小さく 小さ
長い 長く / 短い 短く
新しい 新しく / 古い 古く
重い 重く / 軽い 軽く
熱い 暑い / 冷たい 寒い
好き / 嫌い
良い 良く / 悪い 悪く
簡単 易しい / 難しい 困難
増税 / 減税
昇順 / 降順
奇数 / 偶数
男性 / 女性
父 / 母
息子 / 娘
夫 / 妻
兄 / 弟
姉 / 妹
高血圧 / 低血圧
`,
  ko: `
증가 ^늘어 ^늘었 ^늘려 ^늘리 ^늘린 상승 ^올랐 ^올라 ^오르 ^올려 ^올리 ^올린 ^올릴 / 감소 ^줄어 ^줄었 ^줄여 ^줄이 ^줄인 하락 ^내렸 ^내려 ^내리 ^내린 ^내릴 ^떨어
인상 / 인하
확대 / 축소
강화 / 약화
허용 허가 허락 승인 / 금지 불허 / 필수
승인 동의 찬성 수락 / 거절 거부 반려 반대 기각
찬성 / 반대
긍정 / 부정
^켜 ^켰 ^켠 ^켤 ^켭 / ^꺼 ^껐 ^끄고 ^끄기 ^끄는 ^끄면 ^끄세 ^끈 ^끌게 ^끌까 ^끕
^꺼내 ^꺼냈 ^꺼낸 ^꺼낼 ^꺼야 ^꺼예 ^꺼에
^열어 ^열었 ^열고 ^여는 ^엽니 ^여세 / ^닫
활성화 / 비활성화
시작 / 종료 끝내 끝났 끝나 중지 중단 마감
계속 / 중지 중단 멈춰 멈추
연결 / 해제 ^끊
로그인 / 로그아웃
설치 / 제거 삭제
추가 / 삭제 제거 제외
저장 / 삭제
포함 / 제외
업로드 / 다운로드
가져오기 / 내보내기
입력 / 출력
입구 / 출구
입금 / 출금
입고 / 출고
입사 / 퇴사
입원 / 퇴원
채용 / 해고
수입 / 수출
수입 / 지출
흑자 이익 / 적자 손실
자산 / 부채
구매 구입 매수 ^샀 / 판매 매도 매각 ^팔았
매수 / 매도
발신 송신 / 수신
잠금 ^잠그 ^잠가 / 해제 ^풀어
표시 / 숨김 숨기 숨겨
공개 / 비공개
성공 / 실패
^이겼 ^이기고 ^이긴 ^이길 승리 / 패배
합격 / 불합격
정상 / 비정상
^맞는 ^맞습 ^옳 / ^틀린 ^틀렸
유효 / 무효
합법 / 불법
안전 / 위험
유리 / 불리
장점 / 단점
양성 / 음성
필수 / 선택사항
자동 / 수동
최대 최고 상한 / 최소 최저 하한
이상 초과 / 이하 미만
이전 전에 / 이후 후에
식전 / 식후
오전 / 오후
아침 / 저녁
빨리 일찍 / 늦게 천천히
처음 / 마지막
왼쪽 / 오른쪽
위쪽 / 아래쪽
안쪽 내부 / 바깥쪽 외부
국내 / 해외 국외
높은 높게 높아 높였 높이 / 낮은 낮게 낮아 낮췄 낮추 낮춰
^많은 ^많이 ^많아 / ^적은 ^적게
^크게 ^커졌 / ^작게 ^작아
^비싼 ^비싸 / ^싼 저렴
쉬운 쉽게 / 어려운 어렵
좋은 좋아 / 나쁜 나빠 싫어
오름차순 / 내림차순
홀수 / 짝수
남성 남자 / 여성 여자
아버지 아빠 / 어머니 엄마
고혈압 / 저혈압
`,
  en: `
increas* grow grew grown growing rise rises rose risen rising raise raises raised raising / decreas* reduc* fall falls fell fallen falling drop drops dropped dropping lower lowers lowered lowering declin* shrink shrank shrunk
gain gains gained / lose loses lost losing loss losses
expand* / shrink shrank shrunk collaps*
accelerat* / decelerat*
speed / slow
upgrad* / downgrad*
strengthen* / weaken*
allow* permit* permission approv* authoriz* authoris* / forbid* forbade prohibit* ban banned bans deny denies denied disallow* block blocks blocked / mandatory
approv* accept* agree agrees agreed agreeing / reject* refus* declin* deny denies denied disapprov* disagree*
mandatory required compulsory / optional
support* / oppos*
confirm confirms confirmed / deny denies denied
enabl* activat* / disabl* deactivat*
open opens opened opening / close closes closed closing shut
start starts started starting begin begins began begun beginning / stop stops stopped stopping end ends ended ending finish finishes finished
continu* resum* / stop stops stopped stopping paus*
connect connects connected connecting / disconnect*
attach attaches attached / detach*
install installs installed installing / uninstall*
add adds added adding / remov* delet* subtract*
save saves saved saving keep keeps kept / delet* discard* erase*
insert* / remov* delet*
includ* / exclud*
upload* / download*
import imports imported importing / export exports exported exporting
input inputs / output outputs
inbound incoming / outbound outgoing
entrance entry / exit
enter enters entered / exit exits exited
arriv* / depart*
lock locks locked locking / unlock*
encrypt* / decrypt*
subscrib* / unsubscrib*
follow follows followed / unfollow*
show shows showed shown / hide hides hid hidden
expand expands expanded / collaps*
public / private confidential
internal / external
inside / outside
inner / outer
indoor indoors / outdoor outdoors
upstream / downstream
upstairs / downstairs
over above / under below beneath
before / after
earlier / later
early / late
first / last
always / never
everyone everybody / nobody
everything / nothing
yes / no
true / false
buy buys bought buying purchas* / sell sells sold selling
buyer buyers / seller sellers
employer* / employee*
landlord* / tenant*
plaintiff* / defendant*
hire hires hired hiring / fire fires fired firing
income revenue* / expense* expenditure*
profit* / loss losses
credit credits credited / debit*
asset assets / liability liabilities
deposit* / withdraw*
surplus / deficit
push pushes pushed pushing / pull pulls pulled pulling
win wins won winning / lose loses lost losing
succeed* success successful successfully / fail fails failed failing failure failures
pass passes passed / fail fails failed
right correct / wrong incorrect
right / left
valid / invalid
legal / illegal
safe / unsafe dangerous
secure / insecure
stable / unstable
possible / impossible
able / unable
available / unavailable
known / unknown
normal / abnormal
visible / invisible hidden
guilty / innocent
advantage* / disadvantage*
strength* / weakness*
positive / negative
benign / malignant
maximum max most highest largest upper / minimum min least lowest smallest fewest lower
more greater / less fewer
high higher / low lower
big bigger large larger / small smaller
long longer / short shorter
fast faster quick quickly / slow slower slowly
top / bottom
front / back rear
horizontal* / vertical*
clockwise / counterclockwise anticlockwise
ascending / descending
odd / even
north northern / south southern
east eastern / west western
morning / evening afternoon
day / night
hot hotter / cold colder
new newer / old older
good better best / bad worse worst
easy easier / difficult hard harder
cheap cheaper / expensive
full / empty
strong stronger / weak weaker
same identical / different
automatic automatically / manual manually
domestic / foreign overseas
online / offline
frontend / backend
male man men boy / female woman women girl
husband / wife
father dad / mother mom mum
brother / sister
son / daughter
hypertension / hypotension
hyperglycemia / hypoglycemia
hyperthyroidism / hypothyroidism
like likes liked love loves / dislike* hate hates hated
remember* / forget forgets forgot forgotten
`,
  ru: `
увелич* повыс* повыш* вырос* возрос* рост роста расшир* / уменьш* сниз* сниж* сокра* пониз* пониж* упал*
больше более / меньше менее
усил* / ослаб*
ускор* / замедл*
разреш* позвол* одобр* / запрет* запрещ* отклон*
одобр* принял* приня* соглас* / отклон* отказ* отверг*
обязательн* / необязательн*
можно / нельзя
включ* / выключ* отключ*
включая / исключая
включен* / исключен*
активир* / деактивир*
откры* / закры*
нача* начин* запуст* запуск* / законч* заканч* останов* останав* заверш*
продолж* / останов* прекра*
подключ* / отключ*
добав* / удалить удали удалите удалил удалила удалили удален удалена удалены удаляем удаляй убра* убер*
сохран* / удалить удали удалите удалил удалила удалили удален удалена удалены
загруз* / выгруз*
импорт* / экспорт*
ввод / вывод
войти войд* вошел вошл* / выйти выйд* вышел вышл*
приех* прибыл прибыла прибытие / уех* отбыл отбыла отбытие
заблокир* блокир* / разблокир*
зашифр* / расшифр*
показ* / скры*
публичн* открытый / приватн* закрытый
купи* покупа* покупк* / прода*
покупател* / продав*
доход* / расход*
прибыль* / убыт*
актив активы / пассив пассивы
взял взяла взяли взять / дал дала дали дать отдал отдала отдали отдать
выигра* побед* / проигра* пораж*
успех* успешн* / неудач* провал*
правильн* верно / неправильн* неверно
безопасн* / опасн*
законн* / незаконн*
положительн* / отрицательн*
доброкачественн* / злокачественн*
плюс / минус
максим* / миним*
высок* выше / низк* ниже
верхн* / нижн*
вверх / вниз
сверху / снизу
над / под
левый левая левое левую левой левого левом левые слева влево налево / правый правая правое правую правой правого правом правые справа вправо направо
до / после
раньше ранее / позже
рано / поздно
перв* / последн*
внутр* / снаруж* внешн* наруж*
утром утра / вечером вечера
всегда / никогда
все всё / никто ничто ничего
с со / без
быстр* / медленн*
больш* / маленьк* меньш*
длинн* / коротк*
новый новая новое новые новую нового / старый старая старое старые старую старого
горяч* / холодн*
хорош* лучше / плох* хуже
легк* / трудн* сложн*
дешев* / дорогой дорогая дорогое дорогие дорого дороже
автоматическ* / ручн* вручную
муж мужчин* / жена женщин*
отец папа / мать мама
брат брата брату братом братья / сестра сестры сестре сестру сестрой
сын сына сыну сыном / дочь дочери дочка дочки дочку
гипертон* / гипотон*
гипертенз* / гипотенз*
`,
  fr: `
augment* accroitre hausse hausses croissance monter monte montent montee / diminu* redui* baiss* recul* descend*
elarg* agrandi* / retreci* reduit reduire
acceler* / ralent*
renforc* / affaibl*
autoris* permet* permis permise accept* approuv* / interdi* refus* rejet* prohib* / obligatoire obligatoires
accept* approuv* / refus* rejet*
obligatoire obligatoires / facultatif facultative optionnel optionnelle
activ* / desactiv*
allum* / etein* eteign*
ouvr* ouvert ouverte / ferm*
commenc* demarr* debut* / termin* arret* fin fini finir finit
continu* repren* / arret* interromp*
connect* / deconnect*
install* / desinstall*
ajout* / supprim* enlev* retir* retranch*
sauvegard* enregistr* garder garde conserv* / supprim* effac*
inclu* / exclu*
import importer importation importations / export exporter exportation exportations
entree entrees / sortie sorties
entrer / sortir
arriv* / partir parti depart
verrouill* / deverrouill*
chiffr* / dechiffr*
affich* / masqu* cacher cachez
public publique / prive privee
interne / externe
interieur interieure dedans / exterieur exterieure dehors
acheter achete achetes acheteur acheteurs achat achats / vendre vend vendu vendeur vendeurs vente ventes
embauch* / licenci*
recettes revenus / depenses
benefice benefices gain gains profit / perte pertes
actif actifs / passif passifs
credit / debit
gagn* / perd*
reuss* succes / echou* echec echecs
correct correcte / incorrect incorrecte
vrai vraie / faux fausse
valide / invalide
legal legale / illegal illegale
possible / impossible
positif positive / negatif negative
benin benigne / malin maligne
avantage avantages / inconvenient inconvenients desavantage*
maximum maximal maximale / minimum minimal minimale
plus / moins
haut haute hauts / bas basse basses
avec / sans
avant / apres
tot / tard
premier premiere / dernier derniere
toujours / jamais
tout tous / rien
oui / non
gauche / droite
devant / derriere
matin / soir
rapide vite rapidement / lent lente lentement
grand grande / petit petite
long longue / court courte
nouveau nouvelle / vieux vieille ancien ancienne
chaud chaude / froid froide
bon bonne meilleur meilleure mieux / mauvais mauvaise pire
facile / difficile
automatique automatiquement / manuel manuelle manuellement
mari / femme
pere / mere
frere / soeur
fils / fille
hypertension / hypotension
hyperglycemie / hypoglycemie
`,
  de: `
erhoh* steig* stieg* gestiegen zunahme zugenommen vermehr* wachs* gewachsen / senk* gesenkt sink* sank gesunken verringer* reduzier* abnahme abgenommen verminder* fallen fallt
vergroßer* vergrosser* erweiter* / verkleiner*
beschleunig* / verlangsam*
verstark* / abschwach* schwach*
erlaub* genehmig* gestatt* zulass* zugelassen / verbiet* verbot* untersag* / verpflichtend pflicht
genehmig* angenommen annehmen akzeptier* zustimm* zugestimmt / ablehn* abgelehnt verweiger*
verpflichtend erforderlich / optional freiwillig
dafur / dagegen
aktivier* / deaktivier*
einschalt* eingeschaltet anschalt* angeschaltet anmachen / ausschalt* ausgeschaltet abschalt* abgeschaltet ausmachen
offn* geoffnet offen aufmachen / schließ* schliess* geschlossen zumachen
start* begin* begonnen anfang* angefangen / stopp* gestoppt ende enden endet beend* aufhor* aufgehort
fortsetz* fortgesetzt weitermachen / stopp* unterbrech* unterbrochen
verbind* verbunden / trenn* getrennt
anmeld* angemeldet einlogg* / abmeld* abgemeldet auslogg*
installier* / deinstallier*
hinzufug* hinzugefugt erganz* / entfern* losch* geloscht
speicher* gespeichert behalt* / losch* geloscht verwerf*
einschließlich einschliesslich inklusive / ausschließlich ausschliesslich exklusive
hochlad* hochgeladen / herunterlad* heruntergeladen
import* / export*
eingang eingange eingabe / ausgang ausgange ausgabe
einfuhr / ausfuhr
ankunft ankommen angekommen / abfahrt abreise abfahren abgefahren
einnahme* / ausgabe* ausgaben
sperr* gesperrt / entsperr* freigeb* freigegeben
verschlussel* / entschlussel*
anzeig* angezeigt / ausblend* ausgeblendet versteck*
offentlich* / privat* vertraulich*
intern* / extern*
innen drinnen innerhalb / außen aussen draußen draussen außerhalb ausserhalb
kauf* gekauft / verkauf*
kaufer / verkaufer
arbeitgeber* / arbeitnehmer*
vermieter* / mieter*
klager / beklagter beklagte
einstell* eingestellt / entlass* gekundigt
gewinn* gewonnen / verlust* verlier* verloren
erfolg* / misserfolg* scheiter* gescheitert fehlgeschlagen
richtig* korrekt* / falsch*
gultig* / ungultig*
legal / illegal
sicher / unsicher gefahrlich
moglich / unmoglich
positiv* / negativ*
gutartig* / bosartig*
vorteil* / nachteil*
maximal* maximum hochst* / minimal* minimum mindest* niedrigst*
mehr / weniger
hoch hoher hohe / niedrig* tief
oben / unten
links linke linken linker / rechts rechte rechten rechter
vor vorher bevor / nach nachher nachdem
fruher fruh / spater spat
erste ersten erster erstes / letzte letzten letzter letztes
immer / nie niemals
alles / nichts
alle / niemand keiner
ja / nein
mit / ohne
morgens / abends
schnell* / langsam*
groß* gross* / klein*
lang lange langer / kurz kurze kurzer
neu neue neuen neuer neues / alt alte alten alter altes
heiß* heiss* warm* / kalt*
gut gute guten besser beste / schlecht* schlimm*
leicht* / schwer schwierig*
billig* gunstig* / teuer teure
automatisch* / manuell*
mann / frau
vater / mutter
bruder / schwester
sohn / tochter
hypertonie / hypotonie
`,
  es: `
aument* increment* sube suben subio subieron subir subido subida subidas crece crecen crecio crecieron crecer crecido crecimiento / disminu* reduc* reduj* baja bajan bajaron bajar bajado bajada bajadas descen* decrec*
ampli* expandi* / reduc*
aceler* / desaceler* ralentiz*
permit* permis* autoriz* aprob* aprueb* / prohib* rechaz* deneg* / obligatorio obligatoria
aprob* aprueb* acept* / rechaz* deneg*
obligatorio obligatoria / opcional
favor / contra
activ* habilit* / desactiv* deshabilit*
encend* enciend* prende prenden prender / apag*
abre abren abrir abrio abrieron abrimos abra abran abiert* / cerrar cerraron cerramos cerrad* cierr*
empez* empiez* comenz* comienz* iniciar inicia inician inicio iniciado / terminar termina terminan termino terminado acabar acaba acabo acabado finaliz* parar paro parado detener deten detenido
continu* reanud* / detener deten detenido parar paro parado interrump*
conect* / desconect*
instal* / desinstal*
agreg* anad* / elimin* quit* borr*
guard* conserv* / elimin* borr* descart*
inclu* / exclu*
subir sube suben subio subieron subido subida / bajar baja bajan bajaron bajado bajada
cargar carga cargado / descargar descarga descargado
import importar importacion importaciones / export exportar exportacion exportaciones
entrada entradas / salida salidas
entrar entra entran entro entraron / salir sale salen salio salieron
llegar llega llegan llego llegaron llegada / salir sale salen salio salieron salida
bloque* / desbloque*
cifr* / descifr*
mostr* muestr* / ocult*
publico publica / privado privada
interno interna / externo externa
dentro adentro / fuera afuera
comprar compra compran compro compraron comprado compras comprador / vende* venta ventas
contratar contratado contratada contrataron / despid*
ingreso ingresos / gasto gastos
ganancia* beneficio* / perdida perdidas
activo activos / pasivo pasivos
ganar gana ganan gano ganaron ganado / perder perdio perdieron perdido pierde pierden
exito exitos lograr logro logrado / fracas* fallar falla fallan fallo fallaron
correcto correcta / incorrecto incorrecta
verdadero verdadera / falso falsa
valido valida / invalido invalida
legal / ilegal
posible / imposible
positivo positiva / negativo negativa
benigno benigna / maligno maligna
ventaja ventajas / desventaja desventajas
maximo maxima / minimo minima
mas mayor / menos menor
alto alta altos altas / bajo baja bajos bajas
arriba encima / abajo debajo
con / sin
antes / despues
primero primera primer / ultimo ultima
siempre / nunca
todo todos / nada nadie
izquierda / derecha
delante / detras
rapido rapida rapidamente / lento lenta lentamente
grande grandes / pequeno pequena
largo larga / corto corta
nuevo nueva / viejo vieja antiguo antigua
caliente / frio fria
bueno buena bien mejor / malo mala mal peor
facil / dificil
barato barata / caro cara
automatico automatica automaticamente / manual manualmente
hombre / mujer
marido / esposa
padre / madre
hermano / hermana
hijo / hija
hipertension / hipotension
hiperglucemia / hipoglucemia
`,
};

/** Small words that are opposites only after another word: turn it on / off, 3 am / pm, schalte das Licht
 *  ein / aus. Anywhere else they are not read (based off -> based on). `after` is asked of the `within`
 *  words before them, back to a word of `not` (it turned out it is based off). */
export const AFTER: Readonly<Record<string, readonly { after: RegExp; not?: RegExp; within: number; words: string }[]>> = {
  en: [
    { after: /^(?:turn|switch)/u, not: /^(?:out|based|into)$/u, within: 8, words: 'on / off' },
    { after: /^(?:turn|go$|goes$|going$|went$|gone$|scroll)/u, not: /^(?:out|into)$/u, within: 5, words: 'up / down' },
    { after: /^(?:is|are|was|were|be|it's)$/u, within: 1, words: 'up / down' },
    { after: /^(?:\p{Nd}+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirty|fifteen|o'clock)$/u, within: 1, words: 'am / pm' },
  ],
  de: [
    { after: /^schalt/u, within: 6, words: 'ein an / aus' },
    // Not macht, nor after nichts: das macht mir nichts aus, ich mache mir nichts aus Kaffee.
    { after: /^mach(?!t$)/u, not: /^(?:nichts|viel|wenig|was|etwas|kaum)$/u, within: 6, words: 'an / aus' },
  ],
};

/** Simplified / traditional characters of the Chinese words above that the
 *  shared table (stt-polish-guard-cjk-tables.ts) does not hold. */
export const MORE_TRADITIONAL = `
缩縮 强強 严嚴 赞贊 绝絕 驳駁 讨討 厌厭 扬揚 启啓 复復 删刪 丢丟 弃棄 冻凍 绑綁 订訂 叠疊 账賬 赚賺 抛拋 采採 贷貸 库庫 辞辭 债債 确確 乐樂 于於 侧側 横橫 纵縱 针針 烧燒 凉涼 吨噸 仑侖 厘釐 亩畝 顷頃
镑鎊 卢盧 摄攝 启啟 块塊 里裡 里裏 台臺
`;
