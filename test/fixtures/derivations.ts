// 验算的考题：考研数学里常见的一步变形，每题一个对的右边和一个改错的右边。
// dev 用来边做边看；blind 在动手改验算之前就写好，只拿来打分，不照着它调规则。
// chains 全是对的，一步都不该标红；broken 里 at 是标在哪几步都算抓到。
const S = String.raw

export type Area = '高数' | '线代' | '概率'
export interface Pair {
  area: Area
  why: string
  left: string
  right: string
  wrong: string
  /** 初等变换用 \to 连接，其余用等号 */
  link?: string
}
export type Step = { latex: string; why?: string }
export interface Broken {
  steps: Step[]
  at: number[]
}

const of = (area: Area) => ([why, left, right, wrong, link]: string[]): Pair => ({ area, why, left, right, wrong, link })
const chain = (first: string, ...rest: [string, string][]): Step[] => [{ latex: first }, ...rest.map(([latex, why]) => ({ latex, why }))]

export const dev: Pair[] = [
  ...[
    ['洛必达法则', S`\lim_{x\to 0}\frac{\sin x-x}{x^3}`, S`\lim_{x\to 0}\frac{\cos x-1}{3x^2}`, S`\lim_{x\to 0}\frac{\cos x-1}{2x^2}`],
    ['等价无穷小', S`\lim_{x\to 0}\frac{\cos x-1}{3x^2}`, S`-\frac{1}{6}`, S`\frac{1}{6}`],
    ['泰勒公式', S`\lim_{x\to 0}\frac{\ln(1+x)-x}{x^2}`, S`-\frac{1}{2}`, S`\frac{1}{2}`],
    ['重要极限', S`\lim_{x\to\infty}\left(1+\frac{2}{x}\right)^{x}`, S`e^{2}`, S`e`],
    ['分部积分', S`\int_0^1 x e^x\,dx`, S`\left.xe^x\right|_0^1-\int_0^1 e^x\,dx`, S`\left.xe^x\right|_0^1+\int_0^1 e^x\,dx`],
    ['基本积分表', S`\int \frac{1}{1+x^2}\,dx`, S`\arctan x+C`, S`\arcsin x+C`],
    ['基本积分表', S`\int \sec^2 x\,dx`, S`\tan x+C`, S`\cot x+C`],
    ['华里士公式', S`\int_0^{\frac{\pi}{2}}\sin^4 x\,dx`, S`\frac{3}{4}\cdot\frac{1}{2}\cdot\frac{\pi}{2}`, S`\frac{3}{4}\cdot\frac{1}{2}`],
    ['乘法求导', S`\frac{d}{dx}\left(x^2\sin x\right)`, S`2x\sin x+x^2\cos x`, S`2x\cos x`],
    ['变上限积分求导', S`\frac{d}{dx}\int_0^{x}e^{-t^2}\,dt`, S`e^{-x^2}`, S`-e^{-x^2}`],
    ['裂项相消', S`\sum_{n=1}^{\infty}\frac{1}{n(n+1)}`, S`1`, S`2`],
    ['反常积分', S`\int_0^{+\infty}e^{-x}\,dx`, S`1`, S`2`],
    ['先对 y 积分', S`\int_0^1 dx\int_0^x xy\,dy`, S`\int_0^1 \frac{x^3}{2}\,dx`, S`\int_0^1 \frac{x^2}{2}\,dx`],
    ['极坐标', S`\int_0^{2\pi}d\theta\int_0^1 r^3\,dr`, S`\frac{\pi}{2}`, S`\pi`],
    ['几何意义', S`\int_0^1\sqrt{1-x^2}\,dx`, S`\frac{\pi}{4}`, S`\frac{\pi}{2}`],
    ['凑微分', S`\int_1^e\frac{\ln x}{x}\,dx`, S`\frac{1}{2}`, S`1`],
    ['裂项', S`\frac{1}{x(x+1)}`, S`\frac{1}{x}-\frac{1}{x+1}`, S`\frac{1}{x}+\frac{1}{x+1}`],
    ['降幂公式', S`\sin^2 x`, S`\frac{1-\cos 2x}{2}`, S`\frac{1+\cos 2x}{2}`],
    ['对 x 求偏导', S`\frac{\partial}{\partial x}\left(x^2y+y^3\right)`, S`2xy`, S`2xy+3y^2`],
    ['化为极坐标', S`\iint_{x^2+y^2\le 1}(x^2+y^2)\,dx\,dy`, S`\int_0^{2\pi}d\theta\int_0^1 r^3\,dr`, S`\int_0^{2\pi}d\theta\int_0^1 r^2\,dr`],
    ['洛必达法则', S`\lim_{x\to 0^+}x\ln x`, S`0`, S`1`],
    ['瑕积分', S`\int_0^1\ln x\,dx`, S`-1`, S`1`],
    ['瑕积分', S`\int_0^1\frac{1}{\sqrt{x}}\,dx`, S`2`, S`1`],
    ['反常积分', S`\int_1^{+\infty}\frac{1}{x^2}\,dx`, S`1`, S`2`],
    ['累次积分', S`\int_0^1\int_0^{1-x}(x+y)\,dy\,dx`, S`\frac{1}{3}`, S`\frac{1}{6}`],
    ['指数函数展开式', S`\sum_{n=0}^{\infty}\frac{x^n}{n!}`, S`e^x`, S`e^{-x}`],
    ['常用结论', S`\sum_{n=1}^{\infty}\frac{1}{n^2}`, S`\frac{\pi^2}{6}`, S`\frac{\pi^2}{8}`],
    ['等比级数', S`\sum_{n=0}^{\infty}\left(\frac{1}{2}\right)^n`, S`2`, S`1`],
    ['泰勒公式', S`\lim_{x\to 0}\frac{\tan x-\sin x}{x^3}`, S`\frac{1}{2}`, S`0`],
    ['混合偏导', S`\frac{\partial^2}{\partial x\partial y}\left(x^2y^3\right)`, S`6xy^2`, S`6x^2y`],
    ['凑微分', S`\int\frac{x}{1+x^2}\,dx`, S`\frac{1}{2}\ln(1+x^2)+C`, S`\ln(1+x^2)+C`],
    ['分部积分', S`\int\ln x\,dx`, S`x\ln x-x+C`, S`x\ln x+x+C`],
    ['分部积分', S`\int_0^{\pi}x\sin x\,dx`, S`\pi`, S`2\pi`],
    ['奇函数', S`\int_{-1}^{1}x^3\cos x\,dx`, S`0`, S`1`],
    ['去括号', S`e^x(x+1)`, S`xe^x+e^x`, S`xe^x+1`],
    ['去括号', S`a(b+c)`, S`ab+ac`, S`ab+c`]
  ].map(of('高数')),
  ...[
    ['二阶行列式', S`\begin{vmatrix}1&2\\3&4\end{vmatrix}`, S`1\cdot 4-2\cdot 3`, S`1\cdot 4+2\cdot 3`],
    ['展开行列式', S`\begin{vmatrix}\lambda-2&-1\\-1&\lambda-2\end{vmatrix}`, S`(\lambda-2)^2-1`, S`(\lambda-2)^2+1`],
    ['因式分解', S`(\lambda-2)^2-1`, S`(\lambda-1)(\lambda-3)`, S`(\lambda+1)(\lambda-3)`],
    ['矩阵乘法', S`\begin{pmatrix}1&2\\3&4\end{pmatrix}\begin{pmatrix}1\\1\end{pmatrix}`, S`\begin{pmatrix}3\\7\end{pmatrix}`, S`\begin{pmatrix}3\\6\end{pmatrix}`],
    ['范德蒙德行列式', S`\begin{vmatrix}1&1&1\\1&2&4\\1&3&9\end{vmatrix}`, S`(2-1)(3-1)(3-2)`, S`(2-1)(3-1)(3+2)`],
    ['伴随矩阵求逆', S`\begin{pmatrix}1&2\\3&4\end{pmatrix}^{-1}`, S`-\frac{1}{2}\begin{pmatrix}4&-2\\-3&1\end{pmatrix}`, S`\frac{1}{2}\begin{pmatrix}4&-2\\-3&1\end{pmatrix}`],
    ['转置', S`\begin{pmatrix}1&2\\3&4\end{pmatrix}^T`, S`\begin{pmatrix}1&3\\2&4\end{pmatrix}`, S`\begin{pmatrix}1&2\\3&4\end{pmatrix}`],
    ['矩阵平方', S`\begin{pmatrix}1&2\\0&1\end{pmatrix}^2`, S`\begin{pmatrix}1&4\\0&1\end{pmatrix}`, S`\begin{pmatrix}1&2\\0&1\end{pmatrix}`],
    ['数乘与加法', S`2\begin{pmatrix}1&0\\1&1\end{pmatrix}+\begin{pmatrix}0&1\\1&0\end{pmatrix}`, S`\begin{pmatrix}2&1\\3&2\end{pmatrix}`, S`\begin{pmatrix}2&1\\2&2\end{pmatrix}`],
    ['按第一行展开', S`\begin{vmatrix}2&1&0\\1&2&1\\0&1&2\end{vmatrix}`, S`4`, S`5`],
    ['行变换 $r_2-2r_1$', S`\begin{pmatrix}1&2&3\\2&4&7\end{pmatrix}`, S`\begin{pmatrix}1&2&3\\0&0&1\end{pmatrix}`, S`\begin{pmatrix}1&2&3\\0&1&1\end{pmatrix}`, S`\to`],
    ['行变换', S`\begin{bmatrix}1&-1&2\\3&1&2\end{bmatrix}`, S`\begin{bmatrix}1&-1&2\\0&4&-4\end{bmatrix}`, S`\begin{bmatrix}1&-1&2\\0&4&-8\end{bmatrix}`, S`\rightarrow`]
  ].map(of('线代')),
  ...[
    ['期望定义', S`\int_0^1 x\cdot 2x\,dx`, S`\frac{2}{3}`, S`\frac{1}{3}`],
    ['方差公式', S`\frac{1}{2}-\left(\frac{2}{3}\right)^2`, S`\frac{1}{18}`, S`\frac{1}{9}`],
    ['二项分布', S`\binom{5}{2}\left(\frac{1}{2}\right)^5`, S`\frac{5}{16}`, S`\frac{5}{32}`],
    ['二项分布', S`C_5^2\left(\frac{1}{2}\right)^5`, S`\frac{5}{16}`, S`\frac{5}{32}`],
    ['指数分布期望', S`\int_0^{+\infty}x\lambda e^{-\lambda x}\,dx`, S`\frac{1}{\lambda}`, S`\lambda`],
    ['泊松积分', S`\int_{-\infty}^{+\infty}e^{-\frac{x^2}{2}}\,dx`, S`\sqrt{2\pi}`, S`2\pi`],
    ['二项式定理', S`\sum_{k=0}^{n}C_n^k p^k(1-p)^{n-k}`, S`1`, S`p`],
    ['对立事件', S`1-C_3^0\cdot 0.2^0\cdot 0.8^3`, S`0.488`, S`0.512`],
    ['去括号', S`p(1-p)`, S`p-p^2`, S`p+p^2`],
    ['泊松分布归一', S`\sum_{k=0}^{\infty}\frac{\lambda^k}{k!}e^{-\lambda}`, S`1`, S`\lambda`],
    ['几何分布期望', S`\sum_{k=1}^{\infty}k\left(\frac{1}{3}\right)\left(\frac{2}{3}\right)^{k-1}`, S`3`, S`\frac{1}{3}`]
  ].map(of('概率'))
]

export const blind: Pair[] = [
  ...[
    ['洛必达法则', S`\lim_{x\to 0}\frac{e^x-1-x}{x^2}`, S`\lim_{x\to 0}\frac{e^x-1}{2x}`, S`\lim_{x\to 0}\frac{e^x-1}{x}`],
    ['有理化', S`\lim_{x\to +\infty}\left(\sqrt{x^2+x}-x\right)`, S`\frac{1}{2}`, S`1`],
    ['等价无穷小', S`\lim_{x\to 0}\frac{\sqrt{1+x}-1}{x}`, S`\frac{1}{2}`, S`2`],
    ['第二重要极限', S`\lim_{x\to 0}(\cos x)^{\frac{1}{x^2}}`, S`e^{-\frac{1}{2}}`, S`e^{\frac{1}{2}}`],
    ['定积分定义', S`\lim_{n\to\infty}\sum_{k=1}^{n}\frac{1}{n+k}`, S`\ln 2`, S`1`],
    ['洛必达法则', S`\lim_{x\to 0}\frac{\int_0^x\sin t^2\,dt}{x^3}`, S`\frac{1}{3}`, S`\frac{1}{2}`],
    ['部分分式', S`\int\frac{dx}{x^2-1}`, S`\frac{1}{2}\ln\left|\frac{x-1}{x+1}\right|+C`, S`\ln\left|\frac{x-1}{x+1}\right|+C`],
    ['分部积分', S`\int x\cos x\,dx`, S`x\sin x+\cos x+C`, S`x\sin x-\cos x+C`],
    ['分部积分两次', S`\int e^x\sin x\,dx`, S`\frac{1}{2}e^x(\sin x-\cos x)+C`, S`\frac{1}{2}e^x(\sin x+\cos x)+C`],
    ['凑微分', S`\int\tan x\,dx`, S`-\ln|\cos x|+C`, S`\ln|\cos x|+C`],
    ['分部积分', S`\int_0^1\arctan x\,dx`, S`\frac{\pi}{4}-\frac{1}{2}\ln 2`, S`\frac{\pi}{4}+\frac{1}{2}\ln 2`],
    ['根式代换', S`\int_0^{\ln 2}\sqrt{e^x-1}\,dx`, S`2-\frac{\pi}{2}`, S`1-\frac{\pi}{4}`],
    ['凑微分', S`\int_0^{+\infty}xe^{-x^2}\,dx`, S`\frac{1}{2}`, S`1`],
    ['反常积分', S`\int_{-\infty}^{+\infty}\frac{1}{1+x^2}\,dx`, S`\pi`, S`\frac{\pi}{2}`],
    ['瑕积分', S`\int_0^1\frac{1}{\sqrt{1-x^2}}\,dx`, S`\frac{\pi}{2}`, S`\pi`],
    ['交换积分次序', S`\int_0^1 dy\int_y^1 e^{x^2}\,dx`, S`\int_0^1 dx\int_0^x e^{x^2}\,dy`, S`\int_0^1 dx\int_0^1 e^{x^2}\,dy`],
    ['凑微分', S`\int_0^1 xe^{x^2}\,dx`, S`\frac{e-1}{2}`, S`e-1`],
    ['极坐标', S`\int_0^{\frac{\pi}{4}}d\theta\int_0^{\sec\theta}r^2\cos\theta\,dr`, S`\frac{1}{3}`, S`\frac{1}{2}`],
    ['球坐标', S`\int_0^{2\pi}d\theta\int_0^{\pi}\sin\varphi\,d\varphi\int_0^1 r^2\,dr`, S`\frac{4\pi}{3}`, S`\frac{2\pi}{3}`],
    ['对 y 求偏导', S`\frac{\partial}{\partial y}\left(e^{xy}\sin y\right)`, S`xe^{xy}\sin y+e^{xy}\cos y`, S`e^{xy}\sin y+e^{xy}\cos y`],
    ['二阶偏导', S`\frac{\partial^2}{\partial x^2}\ln(x^2+y^2)`, S`\frac{2(y^2-x^2)}{(x^2+y^2)^2}`, S`\frac{2(x^2-y^2)}{(x^2+y^2)^2}`],
    ['变上限积分求导', S`\frac{d}{dx}\int_0^{x^2}\cos t\,dt`, S`2x\cos x^2`, S`\cos x^2`],
    ['对数求导法', S`\left(x^x\right)'`, S`x^x(\ln x+1)`, S`x^x\ln x`],
    ['求导公式', S`\left(\arcsin x\right)'`, S`\frac{1}{\sqrt{1-x^2}}`, S`\frac{1}{1+x^2}`],
    ['错位相减', S`\sum_{n=1}^{\infty}\frac{n}{2^n}`, S`2`, S`1`],
    ['对数展开式', S`\sum_{n=1}^{\infty}\frac{(-1)^{n-1}}{n}`, S`\ln 2`, S`1`],
    ['逐项求导', S`\sum_{n=0}^{\infty}(n+1)x^n`, S`\frac{1}{(1-x)^2}`, S`\frac{1}{1-x}`],
    ['裂项相消', S`\sum_{n=1}^{\infty}\frac{1}{4n^2-1}`, S`\frac{1}{2}`, S`\frac{1}{4}`],
    ['多项式除法', S`\frac{x^3+2x^2-x-2}{x^2-1}`, S`x+2`, S`x-2`],
    ['裂项', S`\frac{1}{(x+1)(x+2)}`, S`\frac{1}{x+1}-\frac{1}{x+2}`, S`\frac{1}{x+2}-\frac{1}{x+1}`],
    ['积化和差', S`\cos x\cos y`, S`\frac{1}{2}[\cos(x+y)+\cos(x-y)]`, S`\frac{1}{2}[\cos(x+y)-\cos(x-y)]`],
    ['对数性质', S`\ln\sqrt{1+x^2}`, S`\frac{1}{2}\ln(1+x^2)`, S`2\ln(1+x^2)`],
    ['贝塔函数', S`\int_0^1 x^2(1-x)^3\,dx`, S`\frac{1}{60}`, S`\frac{1}{30}`],
    ['部分分式', S`\int_1^2\frac{1}{x(1+x)}\,dx`, S`\ln\frac{4}{3}`, S`\ln\frac{3}{2}`]
  ].map(of('高数')),
  ...[
    ['按第一行展开', S`\begin{vmatrix}1&2&3\\4&5&6\\7&8&10\end{vmatrix}`, S`-3`, S`3`],
    ['二阶行列式', S`\left|\begin{matrix}a&b\\c&d\end{matrix}\right|`, S`ad-bc`, S`ad+bc`],
    ['按第一行展开', S`\begin{vmatrix}\lambda-1&0&0\\0&\lambda-2&-1\\0&-1&\lambda-2\end{vmatrix}`, S`(\lambda-1)^2(\lambda-3)`, S`(\lambda-1)(\lambda-3)`],
    ['矩阵乘法', S`\begin{bmatrix}1&0&2\\0&1&1\end{bmatrix}\begin{bmatrix}1&1\\2&0\\0&3\end{bmatrix}`, S`\begin{bmatrix}1&7\\2&3\end{bmatrix}`, S`\begin{bmatrix}1&6\\2&3\end{bmatrix}`],
    ['求逆', S`\left(\begin{matrix}2&1\\1&1\end{matrix}\right)^{-1}`, S`\left(\begin{matrix}1&-1\\-1&2\end{matrix}\right)`, S`\left(\begin{matrix}1&1\\1&2\end{matrix}\right)`],
    ['矩阵的幂', S`\begin{pmatrix}1&1\\0&1\end{pmatrix}^{3}`, S`\begin{pmatrix}1&3\\0&1\end{pmatrix}`, S`\begin{pmatrix}1&1\\0&1\end{pmatrix}`],
    ['初等行变换', S`\begin{pmatrix}1&2&1\\2&3&3\\3&5&4\end{pmatrix}`, S`\begin{pmatrix}1&2&1\\0&-1&1\\0&-1&1\end{pmatrix}`, S`\begin{pmatrix}1&2&1\\0&-1&1\\0&-1&2\end{pmatrix}`, S`\to`],
    ['化为行最简形', S`\left(\begin{array}{ccc|c}1&1&1&6\\0&2&1&7\\0&0&3&9\end{array}\right)`, S`\left(\begin{array}{ccc|c}1&0&0&1\\0&1&0&2\\0&0&1&3\end{array}\right)`, S`\left(\begin{array}{ccc|c}1&0&0&2\\0&1&0&2\\0&0&1&3\end{array}\right)`, S`\to`],
    ['二阶行列式', S`\det\begin{pmatrix}2&1\\4&3\end{pmatrix}`, S`2`, S`10`],
    ['范德蒙德行列式', S`\begin{vmatrix}1&1&1\\a&b&c\\a^2&b^2&c^2\end{vmatrix}`, S`(b-a)(c-a)(c-b)`, S`(b-a)(c-a)(b-c)`],
    ['列乘行', S`\begin{pmatrix}1\\2\\3\end{pmatrix}\begin{pmatrix}1&0&2\end{pmatrix}`, S`\begin{pmatrix}1&0&2\\2&0&4\\3&0&6\end{pmatrix}`, S`\begin{pmatrix}1&0&2\\2&0&4\\3&0&5\end{pmatrix}`],
    ['行乘列', S`\begin{pmatrix}1&2&3\end{pmatrix}\begin{pmatrix}1\\0\\-1\end{pmatrix}`, S`-2`, S`2`],
    ['特征向量', S`\begin{pmatrix}1&2\\2&1\end{pmatrix}\begin{pmatrix}1\\1\end{pmatrix}`, S`3\begin{pmatrix}1\\1\end{pmatrix}`, S`2\begin{pmatrix}1\\1\end{pmatrix}`],
    ['行列式相乘', S`\begin{vmatrix}1&2\\3&4\end{vmatrix}\cdot\begin{vmatrix}2&0\\0&2\end{vmatrix}`, S`-8`, S`-4`],
    ['对角线法则', S`\begin{vmatrix}0&1&2\\1&0&3\\2&3&0\end{vmatrix}`, S`12`, S`-12`],
    ['交换两行', S`\begin{pmatrix}2&4\\1&3\end{pmatrix}`, S`\begin{pmatrix}1&3\\2&4\end{pmatrix}`, S`\begin{pmatrix}1&3\\2&6\end{pmatrix}`, S`\xrightarrow{r_1\leftrightarrow r_2}`]
  ].map(of('线代')),
  ...[
    ['正态密度归一', S`\int_{-\infty}^{+\infty}\frac{1}{\sqrt{2\pi}}e^{-\frac{x^2}{2}}\,dx`, S`1`, S`\frac{1}{2}`],
    ['伽马函数', S`\int_0^{+\infty}x^2e^{-x}\,dx`, S`2`, S`1`],
    ['组合数', S`\mathrm{C}_{10}^{3}`, S`120`, S`720`],
    ['古典概型', S`\frac{\mathrm{C}_4^2\mathrm{C}_6^1}{\mathrm{C}_{10}^3}`, S`\frac{3}{10}`, S`\frac{1}{5}`],
    ['密度归一', S`\int_0^1\int_0^1(x+y)\,dx\,dy`, S`1`, S`2`],
    ['密度归一', S`\int_0^1dx\int_0^x 8xy\,dy`, S`1`, S`\frac{1}{2}`],
    ['至少一次', S`1-\left(1-\frac{1}{3}\right)^4`, S`\frac{65}{81}`, S`\frac{16}{81}`],
    ['泊松分布期望', S`\sum_{k=0}^{\infty}k\cdot\frac{2^k e^{-2}}{k!}`, S`2`, S`4`],
    ['均匀分布期望', S`\int_a^b\frac{x}{b-a}\,dx`, S`\frac{a+b}{2}`, S`\frac{b-a}{2}`],
    ['通分', S`\frac{(b-a)^2}{12}+\left(\frac{a+b}{2}\right)^2`, S`\frac{a^2+ab+b^2}{3}`, S`\frac{a^2+b^2}{3}`],
    ['贝叶斯公式', S`\frac{0.4\times 0.5}{0.4\times 0.5+0.6\times 0.2}`, S`0.625`, S`0.2`],
    ['等比级数', S`\sum_{k=1}^{\infty}p(1-p)^{k-1}`, S`1`, S`p`]
  ].map(of('概率'))
]

export const devChains: Step[][] = [
  chain(S`\lim_{x\to 0}\frac{\sin 3x}{\tan 2x}`, [S`=\lim_{x\to 0}\frac{3x}{2x}`, '等价无穷小'], [S`=\frac{3}{2}`, '约分']),
  chain(S`\lim_{x\to 0}\frac{1-\cos x}{x^2}`, [S`=\frac{\frac{1}{2}x^2}{x^2}`, '等价无穷小'], [S`=\frac{1}{2}`, '约去 $x^2$']),
  chain(S`x^2-3x+2=0`, [S`(x-1)(x-2)=0`, '因式分解'], [S`x=1`, '解得'], [S`x=2`, '另一个根']),
  chain(S`\int_0^a x\,dx=2a`, [S`\frac{a^2}{2}=2a`, '计算左边'], [S`a=4`, '解得']),
  chain(S`\sqrt{x^2-2x+1}`, [S`=|x-1|`, '完全平方'], [S`=1-x`, '因为 $0<x<1$']),
  chain(S`\int_0^1\sqrt{1-x^2}\,dx`, [S`=\int_0^{\frac{\pi}{2}}\cos^2 t\,dt`, '令 $x=\\sin t$'], [S`=\frac{\pi}{4}`, '降幂后积分']),
  chain(S`\int x\sqrt{1+x^2}\,dx`, [S`=\frac{1}{2}\int\sqrt{u}\,du`, '令 $u=1+x^2$'], [S`=\frac{1}{3}u^{\frac{3}{2}}+C`, '积分公式'], [S`=\frac{1}{3}(1+x^2)^{\frac{3}{2}}+C`, '回代']),
  chain(S`A=\begin{pmatrix}2&1\\1&2\end{pmatrix}`, [S`|\lambda E-A|=\begin{vmatrix}\lambda-2&-1\\-1&\lambda-2\end{vmatrix}`, '特征多项式'], [S`=(\lambda-2)^2-1`, '展开'], [S`=(\lambda-1)(\lambda-3)`, '因式分解'], [S`\lambda_1=1,\ \lambda_2=3`, '令其为零']),
  chain(S`\begin{pmatrix}1&2&3\\2&4&7\\1&2&4\end{pmatrix}`, [S`\to\begin{pmatrix}1&2&3\\0&0&1\\0&0&1\end{pmatrix}`, '$r_2-2r_1$，$r_3-r_1$'], [S`\to\begin{pmatrix}1&2&3\\0&0&1\\0&0&0\end{pmatrix}`, '$r_3-r_2$']),
  chain(S`\begin{vmatrix}1&2\\3&4\end{vmatrix}`, [S`=\begin{vmatrix}1&0\\3&-2\end{vmatrix}`, '第二列减去两倍第一列'], [S`=-2`, '对角线相乘']),
  chain(S`y'+y=e^{-x}`, [S`y=e^{-\int dx}\left(\int e^{-x}e^{\int dx}dx+C\right)`, '一阶线性方程公式'], [S`=e^{-x}(x+C)`, '计算积分']),
  chain(S`e^x=1+x+\frac{x^2}{2}+o(x^2)`, [S`e^x-1-x=\frac{x^2}{2}+o(x^2)`, '移项'], [S`\lim_{x\to 0}\frac{e^x-1-x}{x^2}=\frac{1}{2}`, '代入']),
  chain(S`\sum_{n=0}^{\infty}x^n`, [S`=\frac{1}{1-x}`, '当 $|x|<1$ 时']),
  chain(S`D(X)=E(X^2)-[E(X)]^2`, [S`=\int_0^1 x^2\cdot 2x\,dx-\left(\frac{2}{3}\right)^2`, '代入密度'], [S`=\frac{1}{2}-\frac{4}{9}`, '计算积分'], [S`=\frac{1}{18}`, '通分']),
  chain(S`2x+2yy'=0`, [S`y'=-\frac{x}{y}`, '移项']),
  chain(S`f'(0)=\lim_{x\to 0}\frac{f(x)-f(0)}{x}`, [S`=\lim_{x\to 0}\frac{x^2\sin\frac{1}{x}}{x}`, '代入函数'], [S`=\lim_{x\to 0}x\sin\frac{1}{x}`, '约分'], [S`=0`, '有界量乘无穷小']),
  chain(S`\lim_{x\to\infty}\frac{\sin x}{x}`, [S`=0`, '有界量乘无穷小']),
  chain(S`\vec{a}\cdot\vec{b}=|\vec{a}||\vec{b}|\cos\theta`, [S`=2\times 3\times\frac{1}{2}`, '代入'], [S`=3`, '计算']),
  chain(S`\int_0^2|x-1|\,dx`, [S`=\int_0^1(1-x)\,dx+\int_1^2(x-1)\,dx`, '去绝对值'], [S`=\frac{1}{2}+\frac{1}{2}`, '分别计算'], [S`=1`, '相加']),
  chain(S`\lim_{x\to +\infty}\left(\sqrt{x^2+2x}-x\right)`, [S`=\lim_{x\to +\infty}\frac{2x}{\sqrt{x^2+2x}+x}`, '分子有理化'], [S`=\lim_{x\to +\infty}\frac{2}{\sqrt{1+\frac{2}{x}}+1}`, '同除以 $x$'], [S`=1`, '取极限'])
]

export const blindChains: Step[][] = [
  chain(S`I=\int_0^{\frac{\pi}{2}}\frac{\sin x}{\sin x+\cos x}\,dx`, [S`=\int_0^{\frac{\pi}{2}}\frac{\cos t}{\cos t+\sin t}\,dt`, '令 $x=\\frac{\\pi}{2}-t$'], [S`2I=\int_0^{\frac{\pi}{2}}1\,dx`, '两式相加'], [S`I=\frac{\pi}{4}`, '解得']),
  chain(S`\lim_{x\to 0}\frac{e^{x^2}-\cos x}{x^2}`, [S`=\lim_{x\to 0}\frac{e^{x^2}-1}{x^2}+\lim_{x\to 0}\frac{1-\cos x}{x^2}`, '拆成两项'], [S`=1+\frac{1}{2}`, '等价无穷小'], [S`=\frac{3}{2}`, '相加']),
  chain(S`\lim_{x\to 0}\frac{x-\sin x}{x^3}`, [S`=\lim_{x\to 0}\frac{x-\left(x-\frac{x^3}{6}+o(x^3)\right)}{x^3}`, '泰勒展开'], [S`=\frac{1}{6}`, '约分取极限']),
  chain(S`\int\frac{1}{x^2+2x+5}\,dx`, [S`=\int\frac{1}{(x+1)^2+4}\,dx`, '配方'], [S`=\frac{1}{2}\arctan\frac{x+1}{2}+C`, '积分公式']),
  chain(S`\int_0^{+\infty}\frac{1}{x^2+4}\,dx`, [S`=\left.\frac{1}{2}\arctan\frac{x}{2}\right|_0^{+\infty}`, '牛顿—莱布尼茨公式'], [S`=\frac{\pi}{4}`, '代入上下限']),
  chain(S`\iint_D xy\,d\sigma`, [S`=\int_0^1dx\int_{x^2}^{x}xy\,dy`, '化为累次积分'], [S`=\int_0^1\frac{x}{2}(x^2-x^4)\,dx`, '先对 $y$ 积分'], [S`=\frac{1}{2}\left(\frac{1}{4}-\frac{1}{6}\right)`, '再对 $x$ 积分'], [S`=\frac{1}{24}`, '化简']),
  chain(S`\frac{\partial z}{\partial x}=\frac{\partial z}{\partial u}\cdot\frac{\partial u}{\partial x}+\frac{\partial z}{\partial v}\cdot\frac{\partial v}{\partial x}`, [S`=2u\cdot y+2v\cdot 1`, '代入 $z=u^2+v^2$'], [S`=2xy^2+2(x+y)`, '换回 $x,y$']),
  chain(S`A\xi=\begin{pmatrix}2&1\\1&2\end{pmatrix}\begin{pmatrix}1\\1\end{pmatrix}`, [S`=\begin{pmatrix}3\\3\end{pmatrix}`, '矩阵乘法'], [S`=3\xi`, '提出公因数']),
  chain(S`\begin{pmatrix}1&1&2\\2&3&5\\1&2&3\end{pmatrix}`, [S`\to\begin{pmatrix}1&1&2\\0&1&1\\0&1&1\end{pmatrix}`, '行变换'], [S`\to\begin{pmatrix}1&0&1\\0&1&1\\0&0&0\end{pmatrix}`, '继续行变换'], [S`r(A)=2`, '数非零行']),
  chain(S`\begin{pmatrix}1&2\\2&4\end{pmatrix}`, [S`\to\begin{pmatrix}1&0\\2&0\end{pmatrix}`, '列变换 $c_2-2c_1$']),
  chain(S`|A^*|=|A|^{n-1}`, [S`=2^{2}`, '代入 $|A|=2,n=3$'], [S`=4`, '计算']),
  chain(S`P(A\cup B)=P(A)+P(B)-P(AB)`, [S`=0.5+0.4-0.2`, '代入'], [S`=0.7`, '计算']),
  chain(S`E(X)=\int_{-\infty}^{+\infty}xf(x)\,dx`, [S`=\int_0^{+\infty}x\cdot 2e^{-2x}\,dx`, '代入密度'], [S`=\frac{1}{2}`, '分部积分']),
  chain(S`P\{X\ge 1\}=1-P\{X=0\}`, [S`=1-\mathrm{C}_3^0p^0(1-p)^3`, '二项分布'], [S`=1-(1-p)^3`, '化简'], [S`=\frac{19}{27}`, '由题意'], [S`p=\frac{1}{3}`, '解得']),
  chain(S`S=\int_0^1(x-x^2)\,dx`, [S`=\left[\frac{x^2}{2}-\frac{x^3}{3}\right]_0^1`, '求原函数'], [S`=\frac{1}{6}`, '代入上下限']),
  chain(S`y=x^{\sin x}`, [S`\ln y=\sin x\ln x`, '两边取对数'], [S`\frac{y'}{y}=\cos x\ln x+\frac{\sin x}{x}`, '两边求导']),
  chain(S`\sum_{n=1}^{\infty}nx^{n-1}=\left(\sum_{n=1}^{\infty}x^n\right)'`, [S`=\left(\frac{x}{1-x}\right)'`, '等比级数求和'], [S`=\frac{1}{(1-x)^2}`, '求导']),
  chain(S`\oint_L P\,dx+Q\,dy=\iint_D\left(\frac{\partial Q}{\partial x}-\frac{\partial P}{\partial y}\right)dxdy`, [S`=\iint_D 2\,dxdy`, '格林公式'], [S`=2\pi`, '圆的面积是 $\\pi$']),
  chain(S`\lim_{n\to\infty}x_{n+1}=\lim_{n\to\infty}\sqrt{2+x_n}`, [S`a=\sqrt{2+a}`, '两边取极限'], [S`a=2`, '舍去负根']),
  chain(S`\int_0^{\pi}\sqrt{1-\sin x}\,dx`, [S`=\int_0^{\pi}\left|\sin\frac{x}{2}-\cos\frac{x}{2}\right|\,dx`, '配成完全平方'], [S`=4(\sqrt{2}-1)`, '分段积分']),
  chain(S`\rho=\frac{Cov(X,Y)}{\sqrt{D(X)D(Y)}}`, [S`=\frac{0.1}{\sqrt{0.25\times 0.16}}`, '代入'], [S`=0.5`, '计算']),
  chain(S`\frac{dy}{dx}=\frac{y'(t)}{x'(t)}`, [S`=\frac{\sin t}{1-\cos t}`, '代入参数方程'], [S`=\cot\frac{t}{2}`, '半角公式']),
  chain(S`(A+B)^2=A^2+AB+BA+B^2`, [S`=A^2+2AB+B^2`, '因为 $AB=BA$']),
  chain(S`(AB)^{-1}=B^{-1}A^{-1}`, [S`=\begin{pmatrix}1&0\\-1&1\end{pmatrix}`, '代入']),
  chain(S`\int_1^{+\infty}\frac{\ln x}{x^2}\,dx`, [S`=\left.-\frac{\ln x}{x}\right|_1^{+\infty}+\int_1^{+\infty}\frac{1}{x^2}\,dx`, '分部积分'], [S`=0+1`, '分别计算'], [S`=1`, '相加']),
  chain(S`\int_{-1}^{1}\frac{1}{1+e^x}\,dx`, [S`=\int_0^1\left(\frac{1}{1+e^x}+\frac{1}{1+e^{-x}}\right)dx`, '对称区间'], [S`=\int_0^1 1\,dx`, '通分'], [S`=1`, '计算'])
]

export const devBroken: Broken[] = [
  { at: [1, 2], steps: chain(S`\lim_{x\to 0}\frac{1-\cos x}{x^2}`, [S`=\frac{x^2}{x^2}`, '等价无穷小'], [S`=1`, '约分']) },
  { at: [1], steps: chain(S`\int_0^1\sqrt{1-x^2}\,dx`, [S`=\int_0^1\cos^2 t\,dt`, '令 $x=\\sin t$']) },
  { at: [1], steps: chain(S`A=\begin{pmatrix}2&1\\1&2\end{pmatrix}`, [S`|\lambda E-A|=\begin{vmatrix}\lambda-2&1\\-1&\lambda-2\end{vmatrix}`, '特征多项式']) },
  { at: [2], steps: chain(S`D(X)=E(X^2)-[E(X)]^2`, [S`=\int_0^1 x^2\cdot 2x\,dx-\left(\frac{2}{3}\right)^2`, '代入密度'], [S`=\frac{1}{2}-\frac{2}{3}`, '计算积分']) },
  { at: [2], steps: chain(S`\begin{pmatrix}1&2&3\\2&4&7\\1&2&4\end{pmatrix}`, [S`\to\begin{pmatrix}1&2&3\\0&0&1\\0&0&1\end{pmatrix}`, '行变换'], [S`\to\begin{pmatrix}1&2&3\\0&1&0\\0&0&1\end{pmatrix}`, '行变换']) },
  { at: [2], steps: chain(S`\int x\sqrt{1+x^2}\,dx`, [S`=\frac{1}{2}\int\sqrt{u}\,du`, '令 $u=1+x^2$'], [S`=\frac{1}{2}u^{\frac{3}{2}}+C`, '积分公式']) },
  { at: [1], steps: chain(S`\begin{vmatrix}1&2&0\\3&1&1\\0&2&1\end{vmatrix}`, [S`=1\cdot\begin{vmatrix}1&1\\2&1\end{vmatrix}+2\cdot\begin{vmatrix}3&1\\0&1\end{vmatrix}`, '按第一行展开']) },
  { at: [2], steps: chain(S`\lim_{x\to 0}\frac{x-\ln(1+x)}{x^2}`, [S`=\lim_{x\to 0}\frac{1-\frac{1}{1+x}}{2x}`, '洛必达法则'], [S`=\lim_{x\to 0}\frac{1}{1+x}`, '通分化简']) }
]

export const blindBroken: Broken[] = [
  { at: [2], steps: chain(S`\lim_{x\to 0}\frac{e^{x^2}-\cos x}{x^2}`, [S`=\lim_{x\to 0}\frac{e^{x^2}-1}{x^2}+\lim_{x\to 0}\frac{1-\cos x}{x^2}`, '拆成两项'], [S`=1-\frac{1}{2}`, '等价无穷小']) },
  { at: [2], steps: chain(S`\int\frac{1}{x^2+2x+5}\,dx`, [S`=\int\frac{1}{(x+1)^2+4}\,dx`, '配方'], [S`=\arctan\frac{x+1}{2}+C`, '积分公式']) },
  { at: [2], steps: chain(S`\int_0^{+\infty}\frac{1}{x^2+4}\,dx`, [S`=\left.\frac{1}{2}\arctan\frac{x}{2}\right|_0^{+\infty}`, '牛顿—莱布尼茨公式'], [S`=\frac{\pi}{2}`, '代入上下限']) },
  { at: [2], steps: chain(S`\iint_D xy\,d\sigma`, [S`=\int_0^1dx\int_{x^2}^{x}xy\,dy`, '化为累次积分'], [S`=\int_0^1\frac{x}{2}(x-x^4)\,dx`, '先对 $y$ 积分']) },
  { at: [1, 2], steps: chain(S`\lim_{x\to 0}\frac{\tan x-\sin x}{x^3}`, [S`=\frac{x-x}{x^3}`, '等价无穷小'], [S`=0`, '分子为零']) },
  { at: [1], steps: chain(S`\int_0^4\frac{1}{1+\sqrt{x}}\,dx`, [S`=\int_0^2\frac{1}{1+t}\,dt`, '令 $x=t^2$']) },
  { at: [1], steps: chain(S`\begin{pmatrix}1&1&2\\2&3&5\\1&2&3\end{pmatrix}`, [S`\to\begin{pmatrix}1&1&2\\0&1&1\\0&1&2\end{pmatrix}`, '行变换']) },
  { at: [1], steps: chain(S`A=\begin{pmatrix}1&2\\0&3\end{pmatrix}`, [S`A^2=\begin{pmatrix}1&4\\0&9\end{pmatrix}`, '矩阵平方']) },
  { at: [2], steps: chain(S`E(X)=\int_{-\infty}^{+\infty}xf(x)\,dx`, [S`=\int_0^{+\infty}x\cdot 2e^{-2x}\,dx`, '代入密度'], [S`=1`, '分部积分']) },
  { at: [2], steps: chain(S`\rho=\frac{Cov(X,Y)}{\sqrt{D(X)D(Y)}}`, [S`=\frac{0.1}{\sqrt{0.25\times 0.16}}`, '代入'], [S`=0.25`, '计算']) }
]

/** 打分：抓到几道错的；把对的标红（误报）和把错的判成对的，一道都不该有 */
export type Check = (steps: readonly Step[]) => ('mismatch' | 'verified' | 'conditional' | 'unchecked')[]

export function score(check: Check, pairs: readonly Pair[], chains: readonly Step[][], broken: readonly Broken[]) {
  const areas: Record<string, { total: number; caught: number; verified: number }> = {}
  const missed: string[] = []
  const alarms: string[] = []
  const fooled: string[] = []
  for (const { area, why, left, right, wrong, link = '=' } of pairs) {
    const run = (rhs: string) => check([{ latex: left }, { latex: `${link} ${rhs}`, why }])
    const good = run(right)
    const bad = run(wrong)
    const tally = (areas[area] ??= { total: 0, caught: 0, verified: 0 })
    tally.total++
    if (good.includes('mismatch')) alarms.push(`${left} ${link} ${right}`)
    if (good[1] === 'verified') tally.verified++
    if (bad[1] === 'mismatch') tally.caught++
    else missed.push(`${area}｜${why}｜${left} ${link} ${wrong}`)
    if (bad[1] === 'verified') fooled.push(`${left} ${link} ${wrong}`)
  }
  for (const steps of chains) {
    check(steps).forEach((status, i) => {
      if (status === 'mismatch') alarms.push(`第 ${i + 1} 步：${steps.map((s) => s.latex).join('  ')}`)
    })
  }
  const tally = (areas['多步推导'] = { total: broken.length, caught: 0, verified: 0 })
  for (const { steps, at } of broken) {
    const marked = check(steps).flatMap((status, i) => (status === 'mismatch' ? [i] : []))
    if (marked.length && marked.every((i) => i >= at[0]) && at.includes(marked[0])) tally.caught++
    else missed.push(`多步推导｜标在 [${marked}]，应在 [${at}]｜${steps.map((s) => s.latex).join('  ')}`)
  }
  const total = Object.values(areas).reduce((n, a) => n + a.total, 0)
  const caught = Object.values(areas).reduce((n, a) => n + a.caught, 0)
  return { areas, total, caught, alarms, fooled, missed }
}
