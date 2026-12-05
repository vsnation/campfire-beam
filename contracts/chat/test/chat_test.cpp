// Native test of the Beam PWA chat contract together with BEAM's real DEX (amm) and DAO vault contracts.
//
// Built inside a BEAM source tree (bvm/unittest), see ../build_test.sh. Runs the compiled wasm of all four
// shaders (our contract + app, amm, dao-vault) in BEAM's own interpreter, and checks for every kernel the
// app shader builds that:
//   - the funds the contracts actually lock/unlock equal the funds the wallet declares (else the
//     transaction would not balance and the network would reject it),
//   - the keys the contract asks signatures for equal the keys the wallet signs with,
//   - the declared charge covers the measured one (else the fee would be too low).
#define HOST_BUILD
#pragma clang diagnostic ignored "-Wnontrivial-memcall"

#include "../../core/block_rw.h"
#include "../../utility/test_helpers.h"
#include "../../utility/blobmap.h"
#include "../../utility/hex.h"
#include "../bvm2.h"
#include "../bvm2_impl.h"

#include <sstream>
#include <regex>
#include <map>
#include <set>

namespace Shaders {
#define BEAM_EXPORT
#include "../Shaders/common.h"
#include "../Shaders/Math.h"
#include "../Shaders/dao-vault/contract.h"
#include "../Shaders/amm/contract.h"
#include "../Shaders/pwa_chat/contract.h"
    template <bool bToShader, typename T> void Convert(T&) {} // all little-endian here
}

namespace ECC {
    void SetRandom(uintBig& x) { GenRandom(x); }
    void SetRandom(Key::IKdf::Ptr& pRes)
    {
        uintBig seed;
        SetRandom(seed);
        HKdf::Create(pRes, seed);
    }
}

int g_TestsFailed = 0;
int g_Checks = 0;

void TestFailed(const char* szExpr, uint32_t nLine)
{
    printf("Test failed! Line=%u, Expression: %s\n", nLine, szExpr);
    g_TestsFailed++;
    fflush(stdout);
}

#define verify_test(x) do { g_Checks++; if (!(x)) TestFailed(#x, __LINE__); } while (false)

#include "contract_test_processor.h"

namespace beam::bvm2 {

using namespace Shaders::PwaChat;
namespace Amm = Shaders::Amm;
namespace DaoVault = Shaders::DaoVault;

static const char* g_szDir = ".";

std::string PathOf(const char* sz) { return std::string(g_szDir) + "/" + sz; }

struct Proc :public ContractTestProcessor
{
    ByteBuffer m_CodeAmm, m_CodeVault, m_CodeChat;
    ContractID m_cidAmm, m_cidVault, m_cidChat;

    std::map<std::string, uint32_t> m_MaxCharge; // per comment
    std::map<std::string, uint32_t> m_Declared;

    uint32_t get_WasmVersion() override { return 1; }

    uint32_t m_LastCharge = 0;
    std::vector<ECC::Point> m_LastSigs;
    FundsChangeMap m_LastFunds;

    bool Run(const ContractID& cid, uint32_t iMethod, const Blob& args)
    {
        m_vSigs.clear();
        m_LastFunds.m_Map.clear();
        m_pFundsIO = &m_LastFunds;
        bool b = RunGuarded(cid, iMethod, args, nullptr);
        m_pFundsIO = nullptr;
        m_LastCharge = Limits::BlockCharge - m_Charge;
        m_LastSigs = m_vSigs;
        return b;
    }

    template <typename T>
    bool RunT(const T& arg, const ContractID* pCid = nullptr)
    {
        return Run(pCid ? *pCid : m_cidChat, T::s_iMethod, Blob(&arg, sizeof(arg)));
    }

    // install a contract at a given id (the DEX at its mainnet id, so the app shader's constant is right)
    bool DeployAt(const ContractID& cid, const ByteBuffer& code, const Blob& args)
    {
        SaveVar(cid, code);
        try {
            RunMany(cid, 0, args);
        } catch (const std::exception& e) {
            std::cout << "deploy failed: " << e.what() << std::endl;
            return false;
        }
        return true;
    }

    AmountSigned Locked(const ContractID& cid, Asset::ID aid)
    {
        VarKey vk;
        vk.Set(cid);
        vk.Append(VarKey::Tag::LockedAmount, uintBigFrom(aid));
        Blob val;
        LoadVar(vk.ToBlob(), val);
        if (!val.n)
            return 0;
        // stored as a 128-bit big-endian number
        verify_test(val.n == 16);
        auto pB = reinterpret_cast<const uint8_t*>(val.p);
        uint64_t hi = 0, lo = 0;
        for (int i = 0; i < 8; i++) hi = (hi << 8) | pB[i];
        for (int i = 8; i < 16; i++) lo = (lo << 8) | pB[i];
        verify_test(!hi);
        return (AmountSigned) lo;
    }

    template <typename TKey, typename TVal>
    bool ReadChat(const TKey& k, TVal& v)
    {
        VarKey vk;
        vk.Set(m_cidChat);
        vk.Append(VarKey::Tag::Internal, Blob(&k, sizeof(k)));
        Blob val;
        LoadVar(vk.ToBlob(), val);
        if (val.n != sizeof(v))
            return false;
        memcpy(&v, val.p, sizeof(v));
        return true;
    }

    template <typename TKey>
    bool HasChat(const TKey& k)
    {
        VarKey vk;
        vk.Set(m_cidChat);
        vk.Append(VarKey::Tag::Internal, Blob(&k, sizeof(k)));
        Blob val;
        LoadVar(vk.ToBlob(), val);
        return val.n > 0;
    }

    Amm::Totals PoolTotals()
    {
        Amm::Pool::Key k;
        k.m_ID.m_Aid1 = 0;
        k.m_ID.m_Aid2 = 47;
        k.m_ID.m_Fees.m_Kind = 2;
        VarKey vk;
        vk.Set(m_cidAmm);
        vk.Append(VarKey::Tag::Internal, Blob(&k, sizeof(k)));
        Blob val;
        LoadVar(vk.ToBlob(), val);
        Amm::Pool p;
        verify_test(val.n == sizeof(p));
        memcpy(&p, val.p, sizeof(p));
        return p.m_Totals;
    }

    void TestAll();
};

struct Manager :public ProcessorManager
{
    Proc& m_Proc;
    std::ostringstream m_Out;
    ByteBuffer m_bufCode;

    Manager(Proc& p) :m_Proc(p) { m_pOut = &m_Out; }

    void SelectContext(bool, uint32_t) override { m_Context.m_Height = m_Proc.m_Height; }

    struct VarEnumCtx :public IReadVars
    {
        BlobMap::Set::iterator m_it, m_itEnd;
        bool MoveNext() override
        {
            if (m_it == m_itEnd)
                return false;
            const auto& x = *m_it;
            m_LastKey = x.ToBlob();
            m_LastVal = x.m_Data;
            m_it++;
            return true;
        }
    };

    void VarsEnum(const Blob& kMin, const Blob& kMax, IReadVars::Ptr& pRes) override
    {
        if (getenv("CHAT_TRACE"))
            std::cout << "enum " << to_hex(kMin.p, kMin.n) << " .. " << to_hex(kMax.p, kMax.n) << std::endl;
        auto p = std::make_unique<VarEnumCtx>();
        ZeroObject(p->m_LastKey);
        ZeroObject(p->m_LastVal);
        p->m_it = m_Proc.m_Vars.lower_bound(kMin, BlobMap::Set::Comparator());
        p->m_itEnd = m_Proc.m_Vars.upper_bound(kMax, BlobMap::Set::Comparator());
        pRes = std::move(p);
    }

    std::string m_Last;

    // run the app shader with the current m_Args; the invoke entries end up in m_InvokeData
    bool Call()
    {
        m_InvokeData.m_vec.clear();
        m_Out.str("");
        try
        {
            ResetBase();
            m_Code = m_bufCode;
            Shaders::Env::g_pEnv = this;
            for (CallMethod(1); !IsDone(); )
                RunOnce();
        }
        catch (const std::exception& e)
        {
            std::cout << "app shader failed: " << e.what() << std::endl;
            return false;
        }
        m_Last = m_Out.str();
        return true;
    }

    bool HasError() const { return m_Last.find("\"error\"") != std::string::npos; }

    std::string Get(const char* szName) const
    {
        std::regex re(std::string("\"") + szName + "\": *\"?([0-9a-zA-Z_]+)\"?");
        std::smatch m;
        if (std::regex_search(m_Last, m, re))
            return m[1];
        return "";
    }

    uint64_t GetNum(const char* szName) const
    {
        auto s = Get(szName);
        return s.empty() ? 0 : std::stoull(s);
    }
};

struct Wallet
{
    Key::IKdf::Ptr m_pKdf;
    Shaders::PubKey m_Pk;   // chat key
    ECC::Point m_Addr;      // SBBS key of the address
    uint64_t m_Channel;
    std::string m_AddrHex;

    // The channel argument is ignored: like every BEAM wallet, the channel follows from the address key.
    void Init(const ContractID& cidChat, uint64_t /* channel */)
    {
        ECC::SetRandom(m_pKdf);

        // chat key, as the app shader and sign_message derive it
        uint8_t km[13 + 32];
        memcpy(km, "pwa-chat.user", 13);
        memcpy(km + 13, cidChat.m_pData, 32);
        ECC::Hash::Value hv;
        ECC::Hash::Processor() << "bvm.m.key" << Blob(km, sizeof(km)) >> hv;
        ECC::Point::Native pt;
        m_pKdf->DerivePKeyG(pt, hv);
        ECC::Point p;
        pt.Export(p);
        memcpy(&m_Pk, &p, sizeof(p));

        // an SBBS address: some valid curve x
        ECC::Scalar::Native sk;
        ECC::uintBig seed;
        ECC::GenRandom(seed);
        sk.GenRandomNnz();
        ECC::Point::Native pA = ECC::Context::get().G * sk;
        pA.Export(m_Addr);
        m_Channel = (((uint64_t) (m_Addr.m_X.m_pData[6] & 3)) << 8) | m_Addr.m_X.m_pData[7]; // SetChannelFromPk
        m_AddrHex = AddrHex(m_Channel, m_Addr.m_X);
    }

    static std::string AddrHex(uint64_t channel, const ECC::uintBig& x)
    {
        uint8_t b[40];
        for (int i = 0; i < 8; i++)
            b[i] = (uint8_t) (channel >> (8 * (7 - i)));
        memcpy(b + 8, x.m_pData, 32);
        return to_hex(b, sizeof(b));
    }

    // as the wallet prints it (EncodeToHex / SkipLeadingZeroes): leading zero DIGITS dropped, often an odd count
    std::string ShortHex() const
    {
        size_t i = 0;
        while (i + 1 < m_AddrHex.size() && m_AddrHex[i] == '0') i++;
        return m_AddrHex.substr(i);
    }

    void ToAddr(Addr& a) const
    {
        auto v = from_hex(m_AddrHex);
        memcpy(a.m_p, v.data(), 40);
    }
};

// Execute every kernel the app shader built, in order, the way the network will, and check each one.
static bool Exec(Proc& proc, Manager& man, Wallet& u, bool bExpectOk = true)
{
    auto vec = std::move(man.m_InvokeData.m_vec);
    if (vec.empty())
        return false;

    size_t nUndo = proc.m_lstUndo.size();
    bool bOk = true;

    for (auto& e : vec)
    {
        if (!proc.Run(e.m_Cid, e.m_iMethod, e.m_Args))
        {
            bOk = false;
            break;
        }

        // funds: what the contracts did == what the wallet declared
        std::map<Asset::ID, AmountSigned> actual;
        for (const auto& [aid, v] : proc.m_LastFunds.m_Map)
        {
            auto s = -(AmountSigned) AmountBig::get_Lo(v); // the map counts a lock as negative
            if (s)
                actual[aid] = s;
        }
        std::map<Asset::ID, AmountSigned> declared;
        for (const auto& [aid, v] : e.m_Spend)
            if (v)
                declared[aid] = v;
        if (actual != declared)
        {
            std::cout << "funds mismatch in '" << e.m_sComment << "'" << std::endl;
            for (auto& [a, v] : actual) std::cout << "  actual aid " << a << ": " << v << std::endl;
            for (auto& [a, v] : declared) std::cout << "  declared aid " << a << ": " << v << std::endl;
            bOk = false;
            break;
        }

        // signatures: the contract's AddSig keys == the keys the wallet signs with
        std::multiset<std::string> sigNeed, sigHave;
        for (const auto& p : proc.m_LastSigs)
            sigNeed.insert(to_hex(&p, sizeof(p)));
        for (const auto& hv : e.m_vSig)
        {
            ECC::Point::Native pt;
            u.m_pKdf->DerivePKeyG(pt, hv);
            ECC::Point p;
            pt.Export(p);
            sigHave.insert(to_hex(&p, sizeof(p)));
        }
        if (sigNeed != sigHave)
        {
            std::cout << "signature mismatch in '" << e.m_sComment << "'" << std::endl;
            bOk = false;
            break;
        }

        // charge
        auto& mx = proc.m_MaxCharge[e.m_sComment];
        mx = std::max(mx, proc.m_LastCharge);
        proc.m_Declared[e.m_sComment] = e.m_Charge;
        if (e.m_Charge && proc.m_LastCharge > e.m_Charge)
        {
            std::cout << "charge " << proc.m_LastCharge << " > declared " << e.m_Charge << " in '" << e.m_sComment << "'" << std::endl;
            bOk = false;
            break;
        }
    }

    if (!bOk)
        proc.UndoChanges(nUndo); // a transaction is all or nothing

    if (bOk != bExpectOk)
        std::cout << "  (last app output: " << man.m_Last << ")" << std::endl;
    return bOk;
}

static void SetCid(Manager& man, const ContractID& cid) { man.set_ArgBlob("cid", cid); }

static void Args(Manager& man, const ContractID& cid, const char* szRole, const char* szAction)
{
    man.m_Args.clear();
    man.m_Args["role"] = szRole;
    man.m_Args["action"] = szAction;
    SetCid(man, cid);
}

static std::string Hex(const std::string& s) { return to_hex(s.data(), s.size()); }

template <typename T>
static std::string HexOf(const T& x) { return to_hex(&x, sizeof(x)); }

template <uint32_t n>
static void SetText(char (&dst)[n], const char* sz)
{
    memset(dst, 0, n);
    memcpy(dst, sz, std::min<size_t>(n, strlen(sz)));
}

void Proc::TestAll()
{
    m_Height = 3900000;

    AddCodeEx(m_CodeVault, PathOf("dao-vault/contract.wasm").c_str(), Kind::Contract);
    AddCodeEx(m_CodeAmm, PathOf("amm/contract.wasm").c_str(), Kind::Contract);
    AddCodeEx(m_CodeChat, PathOf("pwa_chat/contract.wasm").c_str(), Kind::Contract);

    // asset ids 1..59 taken, so the pool's LP token gets 60 as on mainnet
    for (Asset::ID aid = 1; aid < 60; aid++)
    {
        auto& v = m_Assets[aid];
        v.m_Amount = 0;
        v.m_Deposit = 0;
    }

    {
        DaoVault::Method::Create args;
        ZeroObject(args);
        args.m_Upgradable.m_MinApprovers = 1;
        verify_test(ContractCreate_T(m_cidVault, m_CodeVault, args));
    }

    {
        // the mainnet id
        auto v = from_hex("729fe098d9fd2b57705db1a05a74103dd4b891f535aef2ae69b47bcfdeef9cbf");
        memcpy(m_cidAmm.m_pData, v.data(), 32);

        Amm::Method::Create args;
        ZeroObject(args);
        args.m_Upgradable.m_MinApprovers = 1;
        args.m_Settings.m_cidDaoVault = m_cidVault;
        verify_test(DeployAt(m_cidAmm, m_CodeAmm, Blob(&args, sizeof(args))));
    }

    {
        Amm::Method::PoolCreate args;
        ZeroObject(args);
        args.m_Pid.m_Aid1 = 0;
        args.m_Pid.m_Aid2 = 47;
        args.m_Pid.m_Fees.m_Kind = 2;
        verify_test(RunT(args, &m_cidAmm));
    }
    {
        // mainnet-like reserves: ~338,600 BEAM / ~1,382 NPH
        Amm::Method::AddLiquidity args;
        ZeroObject(args);
        args.m_Pid.m_Aid1 = 0;
        args.m_Pid.m_Aid2 = 47;
        args.m_Pid.m_Fees.m_Kind = 2;
        args.m_Amounts.m_Tok1 = 33860000000000ULL;
        args.m_Amounts.m_Tok2 = 138200000000ULL;
        verify_test(RunT(args, &m_cidAmm));
        verify_test(m_LastFunds.m_Map.count(60)); // LP token is asset 60
    }

    {
        // the live mainnet pool (explorer, 2026-12-05): reserves and LP supply exactly
        Amm::Pool::Key k;
        k.m_ID.m_Aid1 = 0;
        k.m_ID.m_Aid2 = 47;
        k.m_ID.m_Fees.m_Kind = 2;
        VarKey vk;
        vk.Set(m_cidAmm);
        vk.Append(VarKey::Tag::Internal, Blob(&k, sizeof(k)));
        Blob val;
        LoadVar(vk.ToBlob(), val);
        Amm::Pool p;
        memcpy(&p, val.p, sizeof(p));
        p.m_Totals.m_Tok1 = 33859358632507ULL;
        p.m_Totals.m_Tok2 = 138219168951ULL;
        p.m_Totals.m_Ctl = 1852648773738ULL;
        SaveVar(vk.ToBlob(), Blob(&p, sizeof(p)));
    }

    Amm::Totals t0 = PoolTotals();
    // LP that is worth 1 BEAM (both sides counted)
    // the username fee: LP worth about 10 BEAM (half its value is the BEAM side of the pool)
    Amount feeLp = (Amount) ((double) t0.m_Ctl * 10e8 / (2.0 * (double) t0.m_Tok1));
    std::cout << "pool: " << t0.m_Tok1 << " BEAM groth, " << t0.m_Tok2 << " NPH groth, LP supply " << t0.m_Ctl
        << "; fee = " << feeLp << " LP (10 BEAM worth)" << std::endl;

    Manager man(*this);
    man.InitMem();
    AddCodeEx(man.m_bufCode, PathOf("pwa_chat/app.wasm").c_str(), Kind::Manager);

    // -------------------------------------------------- deploy through the app shader
    Key::IKdf::Ptr pOwnerKdf;
    ECC::SetRandom(pOwnerKdf);
    man.m_pPKdf = pOwnerKdf;
    {
        man.m_Args.clear();
        man.m_Args["role"] = "manager";
        man.m_Args["action"] = "deploy";
        man.m_Args["fee_lp"] = "5"; // below the minimum
        verify_test(man.Call() && man.HasError());

        // deploying for another owner: the named key goes in, checked; a malformed one is refused
        {
            Key::IKdf::Ptr pOther;
            ECC::SetRandom(pOther);
            Wallet w;
            w.Init(ContractID(), 0);
            man.m_Args["fee_lp"] = std::to_string(feeLp);
            man.set_ArgBlob("owner", Blob(&w.m_Pk, sizeof(w.m_Pk)));
            verify_test(man.Call() && !man.HasError() && man.m_InvokeData.m_vec.size() == 1);
            Method::Ctor co;
            memcpy(&co, man.m_InvokeData.m_vec.front().m_Args.data(), sizeof(co));
            verify_test(!memcmp(&co.m_Owner, &w.m_Pk, sizeof(w.m_Pk)));
            man.m_InvokeData.m_vec.clear();
            man.m_Args["owner"] = HexOf(w.m_Pk) + "0";
            verify_test(man.Call() && man.HasError());
            man.m_Args.erase("owner");
        }

        man.m_Args["fee_lp"] = std::to_string(feeLp);
        verify_test(man.Call() && !man.HasError());
        verify_test(man.m_InvokeData.m_vec.size() == 1);
        auto& e = man.m_InvokeData.m_vec.front();
        verify_test(e.m_Args.size() == sizeof(Method::Ctor));

        // the deploy args as the app made them, with a bad fee: the contract refuses
        Method::Ctor c;
        memcpy(&c, e.m_Args.data(), sizeof(c));
        Method::Ctor cBad = c;
        cBad.m_FeeLp = 1;
        ContractID cidBad;
        verify_test(!ContractCreate_T(cidBad, m_CodeChat, cBad));

        verify_test(ContractCreate_T(m_cidChat, m_CodeChat, c));
        man.m_InvokeData.m_vec.clear();
    }
    std::cout << "chat contract deployed" << std::endl;

    // the owner key the app reports is the one in the state
    Shaders::PubKey pkOwner;
    {
        man.m_Args.clear();
        man.m_Args["role"] = "manager";
        man.m_Args["action"] = "owner_key";
        verify_test(man.Call());
        auto v = from_hex(man.Get("owner"));
        verify_test(v.size() == sizeof(pkOwner));
        memcpy(&pkOwner, v.data(), sizeof(pkOwner));
        State s;
        uint8_t k = Tags::s_State;
        verify_test(ReadChat(k, s));
        verify_test(!memcmp(&s.m_Owner, &pkOwner, sizeof(pkOwner)));
        verify_test(s.m_FeeLp == feeLp);
    }

    Wallet a, b, c, d, e;
    a.Init(m_cidChat, 1);
    b.Init(m_cidChat, 2);
    c.Init(m_cidChat, 1023);
    d.Init(m_cidChat, 0);
    e.Init(m_cidChat, 5);

    // -------------------------------------------------- register: fee -> BEAM/NPH liquidity
    auto Register = [&](Wallet& u, const char* szName, const char* szDisplay, bool bExpect) -> bool
    {
        man.m_pPKdf = u.m_pKdf;
        Args(man, m_cidChat, "user", "register");
        man.m_Args["name"] = szName;
        man.m_Args["display"] = Hex(szDisplay);
        man.m_Args["addr"] = u.ShortHex(); // exactly as the wallet API prints it
        if (!man.Call())
            return false;
        if (man.HasError())
        {
            if (bExpect)
                std::cout << "register refused: " << man.m_Last << std::endl;
            return false;
        }
        return Exec(*this, man, u, bExpect);
    };

    {
        // predict: shows the cost, builds nothing
        man.m_pPKdf = a.m_pKdf;
        Args(man, m_cidChat, "user", "register");
        man.m_Args["name"] = "alice";
        man.m_Args["display"] = Hex("Alice");
        man.m_Args["addr"] = a.m_AddrHex;
        man.m_Args["predict"] = "1";
        verify_test(man.Call() && !man.HasError());
        verify_test(man.m_InvokeData.m_vec.empty());
        uint64_t beamTotal = man.GetNum("beam_total");
        uint64_t lp = man.GetNum("lp");
        std::cout << "register would cost " << beamTotal << " groth BEAM (" << man.GetNum("beam_trade") << " trade for "
            << man.GetNum("nph_buy") << " NPH groth, + " << man.GetNum("beam_add") << " added), mint " << lp << " LP" << std::endl;
        verify_test(lp >= feeLp);
        verify_test(lp <= feeLp + feeLp / 50); // within 2% of the fee: the user does not overpay
        verify_test(beamTotal >= 1000000000ULL && beamTotal <= 1020000000ULL); // ~10 BEAM, the trade's 1% included
    }

    Amm::Totals tBefore = PoolTotals();
    AmountSigned lockedBefore = Locked(m_cidChat, 60);
    verify_test(Register(a, "alice", "Alice \xF0\x9F\x8C\xB8", true));
    Amm::Totals tAfter = PoolTotals();
    AmountSigned locked1 = Locked(m_cidChat, 60) - lockedBefore;
    std::cout << "alice registered; LP locked in the chat contract: " << locked1 << std::endl;
    verify_test(locked1 >= (AmountSigned) feeLp);
    verify_test(tAfter.m_Ctl == tBefore.m_Ctl + (Amount) locked1); // every LP minted is locked here
    verify_test(tAfter.m_Tok1 > tBefore.m_Tok1);   // more BEAM in the pool
    verify_test(tAfter.m_Tok2 == tBefore.m_Tok2);  // NPH bought and put straight back
    verify_test(Locked(m_cidVault, 0) > 0);        // the DEX's DAO share of the trade fee

    verify_test(Register(b, "bob", "Bob", true));
    verify_test(Register(c, "carol", "", true));

    // the profile
    {
        NameKey nk;
        SetText(nk.m_Name.m_sz, "alice");
        Profile p;
        verify_test(ReadChat(nk, p));
        verify_test(!memcmp(&p.m_Pk, &a.m_Pk, sizeof(a.m_Pk)));
        Addr ad;
        a.ToAddr(ad);
        verify_test(!memcmp(&p.m_Addr, &ad, sizeof(ad)));
        verify_test(p.m_hRegistered == m_Height);
    }

    // app views
    {
        man.m_pPKdf = a.m_pKdf;
        Args(man, m_cidChat, "user", "me");
        verify_test(man.Call() && man.Get("name") == "alice");
        verify_test(man.Get("pk") == HexOf(a.m_Pk));
        verify_test(man.Get("key_material") == Hex("pwa-chat.user") + HexOf(m_cidChat));

        Args(man, m_cidChat, "user", "view_name");
        man.m_Args["name"] = "bob";
        verify_test(man.Call() && man.GetNum("taken") == 1 && man.Get("pk") == HexOf(b.m_Pk));
        man.m_Args["name"] = "b0b"; // lookalike of nothing registered? 0->o: "bob" -> taken skeleton
        verify_test(man.Call() && man.GetNum("taken") == 0 && man.GetNum("lookalike") == 1);
        man.m_Args["name"] = "dave";
        verify_test(man.Call() && man.GetNum("taken") == 0 && man.GetNum("lookalike") == 0);

        Args(man, m_cidChat, "user", "whois_addr");
        man.m_Args["addr"] = b.m_AddrHex;
        verify_test(man.Call() && man.GetNum("found") == 1 && man.Get("name") == "bob");
        // the wallet's short form (leading zero bytes dropped) means the same address
        man.m_Args["addr"] = b.ShortHex();
        verify_test(man.Call() && man.GetNum("found") == 1 && man.Get("name") == "bob");
        man.m_Args["addr"] = d.m_AddrHex;
        verify_test(man.Call() && man.GetNum("found") == 0);

        Args(man, m_cidChat, "user", "whois_pk");
        man.set_ArgBlob("pk", Blob(&c.m_Pk, sizeof(c.m_Pk)));
        verify_test(man.Call() && man.Get("name") == "carol");

        Args(man, m_cidChat, "user", "view_names");
        verify_test(man.Call());
        verify_test(man.m_Last.find("alice") != std::string::npos && man.m_Last.find("carol") != std::string::npos);
    }

    // refusals, through the app (it refuses before building) and straight at the contract (a hand-made call)
    auto RegDirect = [&](const Wallet& u, const char* szName, Amount lp, const Addr* pAddr = nullptr, const char* szDisplay = "") -> bool
    {
        Method::Register r;
        memset(&r, 0, sizeof(r));
        r.m_Pk = u.m_Pk;
        if (pAddr) r.m_Addr = *pAddr; else u.ToAddr(r.m_Addr);
        SetText(r.m_Name.m_sz, szName);
        SetText(r.m_Display.m_sz, szDisplay);
        r.m_Lp = lp;
        return RunT(r);
    };

    verify_test(!Register(a, "alice2", "", false));      // one name per key
    verify_test(!RegDirect(a, "alice2", feeLp));
    verify_test(!Register(d, "alice", "", false));       // taken
    verify_test(!RegDirect(d, "alice", feeLp));
    verify_test(!Register(d, "a1ice", "", false));       // lookalike
    verify_test(!RegDirect(d, "a1ice", feeLp));
    verify_test(!RegDirect(d, "alic_e", feeLp));         // lookalike (underscores dropped)
    verify_test(!RegDirect(d, "bo_b", feeLp));
    {
        Addr ad;
        b.ToAddr(ad);
        verify_test(!RegDirect(d, "dave", feeLp, &ad));  // bob's address
    }
    verify_test(!RegDirect(d, "dave", feeLp - 1));       // fee not paid
    verify_test(!RegDirect(d, "dave", 0));
    verify_test(!RegDirect(d, "dave", feeLp * 5));       // far more than the fee: refused, protects the user
    for (const char* sz : { "da", "_dave", "dave_", "da__ve", "1dave", "Dave", "dave!", "d ave", "dave\xC3\xA9" })
    {
        bool b = RegDirect(d, sz, feeLp);
        if (b) std::cout << "accepted bad name: " << sz << std::endl;
        verify_test(!b);
    }
    // 33 characters cannot even be expressed in the call; the app refuses it
    verify_test(!Register(d, "abcdefghijklmnopqrstuvwxyz0123456", "", false));
    verify_test(!RegDirect(d, "dave", feeLp, nullptr, "\xE2\x80\xAE" "evil"));   // bidi override
    verify_test(!RegDirect(d, "dave", feeLp, nullptr, "a\x01" "b"));              // control
    verify_test(!RegDirect(d, "dave", feeLp, nullptr, "\xC3"));                   // broken UTF-8
    verify_test(!RegDirect(d, "dave", feeLp, nullptr, "\xE2\x80\x8B" "x"));       // zero width
    {
        Addr ad;
        d.ToAddr(ad);
        Addr bad = ad;
        bad.m_p[6] = 0x04; // channel 1024
        verify_test(!RegDirect(d, "dave", feeLp, &bad));
        bad = ad;
        bad.m_p[7] ^= 1;   // a channel the key does not give: no wallet listens there
        verify_test(!RegDirect(d, "dave", feeLp, &bad));
        bad = ad;
        bad.m_p[6] ^= 2;
        verify_test(!RegDirect(d, "dave", feeLp, &bad));
        bad = ad;
        bad.m_p[0] = 1;    // channel way out of range
        verify_test(!RegDirect(d, "dave", feeLp, &bad));
        bad = ad;
        memset(bad.m_p + 8, 0, 32); // no key
        verify_test(!RegDirect(d, "dave", feeLp, &bad));
        bad = ad;
        memset(bad.m_p + 8, 0xff, 32); // not on the curve
        verify_test(!RegDirect(d, "dave", feeLp, &bad));

        // a name with zero bytes inside, not just at the end
        Method::Register r;
        memset(&r, 0, sizeof(r));
        r.m_Pk = d.m_Pk;
        r.m_Addr = ad;
        memcpy(r.m_Name.m_sz, "dav\0e", 5);
        r.m_Lp = feeLp;
        verify_test(!RunT(r));
    }
    // the lookalike form ignores underscores before it folds letter pairs
    {
        auto Skel = [](const char* sz) {
            NameText t, o;
            memset(&t, 0, sizeof(t));
            SetText(t.m_sz, sz);
            Skeleton(o, t);
            return std::string(o.m_sz, strnlen(o.m_sz, sizeof(o.m_sz)));
        };
        verify_test(Skel("ar_nold") == Skel("arnold"));
        verify_test(Skel("v_v") == Skel("w"));
        verify_test(Skel("bo_b") == Skel("bob"));
        verify_test(Skel("a1ice") == Skel("alice"));
        verify_test(Skel("bob") != Skel("rob"));
    }
    // text: invisible characters and space-only texts refused, ordinary spacing and scripts kept
    {
        auto T = [](const char* sz, bool bNonEmpty) {
            char buf[s_GroupNameMax];
            memset(buf, 0, sizeof(buf));
            memcpy(buf, sz, std::min(strlen(sz), sizeof(buf)));
            return IsValidText(buf, bNonEmpty);
        };
        verify_test(T("Alice B.", true));
        verify_test(T("  x ", true));
        verify_test(T("\xD0\x9F\xD1\x80\xD0\xB8\xD0\xB2\xD0\xB5\xD1\x82 \xF0\x9F\x91\x8B", true)); // Cyrillic + emoji
        verify_test(T("", false));
        verify_test(!T("", true));
        verify_test(!T("   ", true));
        verify_test(!T("   ", false));                               // spaces only, even where text is optional
        verify_test(!T("\xC2\xA0\xE3\x80\x80", true));             // no-break space + ideographic space only
        for (const char* sz : {
            "a\xE3\x85\xA4" "b",     // U+3164 Hangul filler
            "a\xE1\x85\x9F" "b",     // U+115F
            "a\xEF\xBE\xA0" "b",     // U+FFA0
            "a\xCD\x8F" "b",         // U+034F grapheme joiner
            "a\xEF\xB8\x8F" "b",     // U+FE0F variation selector
            "a\xE1\xA0\x8B" "b",     // U+180B
            "a\xE2\xA0\x80" "b",     // U+2800 blank braille
            "a\xF3\xA0\x84\x80" "b", // U+E0100 variation selector supplement
            "a\xE2\x81\xA6" "b",     // U+2066 isolate
        })
        {
            bool b = T(sz, true);
            if (b) std::cout << "accepted hidden text: " << to_hex(sz, strlen(sz)) << std::endl;
            verify_test(!b);
        }
    }
    {
        // the all-zero key would need no signature: refused everywhere
        Wallet z;
        z.Init(m_cidChat, 11);
        memset(&z.m_Pk, 0, sizeof(z.m_Pk));
        verify_test(!RegDirect(z, "zed", feeLp));
    }
    verify_test(RegDirect(d, "dave", feeLp)); // the direct call itself works when it is right
    verify_test(!memcmp(&m_LastSigs.at(0), &d.m_Pk, sizeof(d.m_Pk)) && m_LastSigs.size() == 1);
    // the longest name with the longest display name (16 four-byte characters): its charge still fits
    Wallet q;
    std::string disp;
    {
        q.Init(m_cidChat, 0);
        for (int i = 0; i < 16; i++) disp += "\xF0\x9F\x98\x80";
        verify_test(disp.size() == s_DisplayMax);
        verify_test(Register(q, "qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", disp.c_str(), true));
    }
    {
        // an address whose printed form has an odd number of digits (3 in 4 wallets): read and printed back the same
        Wallet o;
        do o.Init(m_cidChat, 0); while (!(o.ShortHex().size() & 1));
        verify_test(Register(o, "oddy", "", true));
        man.m_pPKdf = o.m_pKdf;
        Args(man, m_cidChat, "user", "whois_addr");
        man.m_Args["addr"] = o.ShortHex();
        verify_test(man.Call() && man.GetNum("found") == 1 && man.Get("name") == "oddy");
        man.m_Args["addr"] = o.m_AddrHex; // the full 80 digits mean the same address
        verify_test(man.Call() && man.GetNum("found") == 1);
        man.m_Args["addr"] = o.ShortHex() + "g";
        verify_test(man.Call() && man.HasError());
        Args(man, m_cidChat, "user", "view_name");
        man.m_Args["name"] = "oddy";
        verify_test(man.Call() && man.Get("addr") == o.ShortHex()); // compares equal to the wallet's own text
    }

    // the plan goes stale if someone trades first: the whole transaction fails, nothing is lost
    {
        man.m_pPKdf = e.m_pKdf;
        Args(man, m_cidChat, "user", "register");
        man.m_Args["name"] = "erin";
        man.m_Args["display"] = Hex("");
        man.m_Args["addr"] = e.m_AddrHex;
        verify_test(man.Call() && !man.HasError());

        Amm::Method::Trade t;
        ZeroObject(t);
        t.m_Pid.m_Aid1 = 47;
        t.m_Pid.m_Aid2 = 0;
        t.m_Pid.m_Fees.m_Kind = 2;
        t.m_Buy1 = 100000000; // 1 NPH
        verify_test(RunT(t, &m_cidAmm));

        Amm::Totals tb = PoolTotals();
        AmountSigned lb = Locked(m_cidChat, 60);
        verify_test(!Exec(*this, man, e, false));
        Amm::Totals ta = PoolTotals();
        verify_test(!memcmp(&ta, &tb, sizeof(ta)));
        verify_test(Locked(m_cidChat, 60) == lb);

        // re-planned on the new pool, it goes through
        verify_test(Register(e, "erin", "", true));
    }

    // -------------------------------------------------- profile
    auto AppCall = [&](Wallet& u, const char* szAction, std::function<void()> fArgs, bool bExpect) -> bool
    {
        man.m_pPKdf = u.m_pKdf;
        Args(man, m_cidChat, "user", szAction);
        if (fArgs)
            fArgs();
        if (!man.Call())
            return false;
        if (man.HasError())
        {
            if (bExpect)
                std::cout << szAction << " refused: " << man.m_Last << std::endl;
            return false;
        }
        return Exec(*this, man, u, bExpect);
    };
    verify_test(AppCall(q, "update_profile", [&] { man.m_Args["display"] = Hex(disp.c_str()); }, true));

    {
        Wallet a2;
        a2.Init(m_cidChat, 3);
        verify_test(AppCall(a, "update_profile", [&] { man.m_Args["display"] = Hex("Alice B."); man.m_Args["addr"] = a2.m_AddrHex; }, true));
        AddrKey ak;
        a.ToAddr(ak.m_Addr);
        verify_test(!HasChat(ak)); // the old address is free again
        a2.ToAddr(ak.m_Addr);
        Shaders::PubKey pk;
        verify_test(ReadChat(ak, pk) && !memcmp(&pk, &a.m_Pk, sizeof(pk)));
        a.m_AddrHex = a2.m_AddrHex;

        // bob's address: refused by the app and by the contract
        verify_test(!AppCall(a, "update_profile", [&] { man.m_Args["addr"] = b.m_AddrHex; }, false));
        Method::UpdateProfile up;
        memset(&up, 0, sizeof(up));
        up.m_Pk = a.m_Pk;
        b.ToAddr(up.m_Addr);
        verify_test(!RunT(up));
        // a key with no name
        Wallet x;
        x.Init(m_cidChat, 9);
        up.m_Pk = x.m_Pk;
        x.ToAddr(up.m_Addr);
        verify_test(!RunT(up));
        // display only, address kept
        verify_test(AppCall(a, "update_profile", [&] { man.m_Args["display"] = Hex("Alice"); }, true));
        verify_test(ReadChat(ak, pk) && !memcmp(&pk, &a.m_Pk, sizeof(pk)));
    }

    // -------------------------------------------------- groups
    std::string gidHex;
    HashValue gid;
    verify_test(AppCall(a, "create_group", [&] {
        man.m_Args["nonce"] = "7";
        man.m_Args["gname"] = Hex("Beam fans \xF0\x9F\x94\xA5");
        man.m_Args["max_members"] = "3";
        man.m_Args["open"] = "0";
    }, true));
    gidHex = man.Get("gid");
    {
        auto v = from_hex(gidHex);
        verify_test(v.size() == 32);
        memcpy(&gid, v.data(), 32);
        GroupKey gk;
        gk.m_Gid = gid;
        Group g;
        verify_test(ReadChat(gk, g) && g.m_Members == 1 && !memcmp(&g.m_Creator, &a.m_Pk, sizeof(a.m_Pk)));
    }
    auto G = [&] { man.m_Args["gid"] = gidHex; };
    auto GT = [&](const Wallet& t) { return [&, pt = &t] { G(); man.set_ArgBlob("target", Blob(&pt->m_Pk, sizeof(pt->m_Pk))); }; };

    // same nonce again: refused
    verify_test(!AppCall(a, "create_group", [&] { man.m_Args["nonce"] = "7"; man.m_Args["gname"] = Hex("x"); man.m_Args["max_members"] = "3"; }, false));
    // a key with no name cannot create
    {
        Wallet x;
        x.Init(m_cidChat, 9);
        verify_test(!AppCall(x, "create_group", [&] { man.m_Args["nonce"] = "1"; man.m_Args["gname"] = Hex("x"); man.m_Args["max_members"] = "3"; }, false));
        Method::CreateGroup cg;
        memset(&cg, 0, sizeof(cg));
        cg.m_Pk = x.m_Pk;
        cg.m_Nonce = 1;
        SetText(cg.m_Name.m_sz, "x");
        cg.m_MaxMembers = 3;
        verify_test(!RunT(cg));
        // nor with an empty or bad name, or a silly size
        cg.m_Pk = a.m_Pk;
        cg.m_Nonce = 99;
        SetText(cg.m_Name.m_sz, "");
        verify_test(!RunT(cg));
        SetText(cg.m_Name.m_sz, "\xE2\x80\xAE" "x");
        verify_test(!RunT(cg));
        SetText(cg.m_Name.m_sz, "ok");
        cg.m_MaxMembers = 0;
        verify_test(!RunT(cg));
        cg.m_MaxMembers = 501;
        verify_test(!RunT(cg));
        cg.m_MaxMembers = 3;
        cg.m_Open = 2;
        verify_test(!RunT(cg));
    }

    // invite-only: bob cannot join until invited
    verify_test(!AppCall(b, "join", G, false));
    verify_test(!AppCall(b, "invite", GT(c), false));           // not a member, cannot invite
    verify_test(AppCall(a, "invite", GT(b), true));
    verify_test(!AppCall(a, "invite", GT(b), false));           // already invited
    {
        Wallet x;
        x.Init(m_cidChat, 9);
        verify_test(!AppCall(a, "invite", GT(x), false));       // no name
    }
    verify_test(AppCall(b, "join", G, true));
    {
        InviteKey ik;
        ik.m_Gid = gid;
        ik.m_Pk = b.m_Pk;
        verify_test(!HasChat(ik));                              // the invite is used up
    }
    verify_test(!AppCall(b, "join", G, false));                 // already a member
    verify_test(!AppCall(c, "join", G, false));

    // roles
    verify_test(!AppCall(b, "set_role", [&] { GT(c)(); man.m_Args["new_role"] = "1"; }, false)); // only the creator
    verify_test(AppCall(a, "set_role", [&] { GT(b)(); man.m_Args["new_role"] = "1"; }, true));
    verify_test(!AppCall(a, "set_role", [&] { GT(a)(); man.m_Args["new_role"] = "0"; }, false)); // not self
    {
        Method::SetRole sr;
        memset(&sr, 0, sizeof(sr));
        sr.m_Pk = a.m_Pk;
        sr.m_Gid = gid;
        sr.m_Target = b.m_Pk;
        sr.m_Role = Role::s_Creator; // no second creator
        verify_test(!RunT(sr));
    }

    // the admin invites carol; carol joins; the group is full at 3
    verify_test(AppCall(b, "invite", GT(c), true));
    verify_test(AppCall(c, "join", G, true));
    verify_test(AppCall(a, "invite", GT(d), true));
    verify_test(!AppCall(d, "join", G, false));                 // full
    {
        man.m_pPKdf = d.m_pKdf;
        Args(man, m_cidChat, "user", "my_invites");
        verify_test(man.Call() && man.m_Last.find(gidHex) != std::string::npos && man.m_Last.find("alice") != std::string::npos);
        man.m_pPKdf = c.m_pKdf;
        Args(man, m_cidChat, "user", "my_invites");
        verify_test(man.Call() && man.m_Last.find(gidHex) == std::string::npos);
    }
    // hex arguments must be whole: a digit short or a digit too many is refused, never cut
    verify_test(!AppCall(d, "uninvite", [&] { man.m_Args["gid"] = gidHex.substr(1); }, false));
    verify_test(!AppCall(d, "uninvite", [&] { man.m_Args["gid"] = gidHex + "0"; }, false));
    verify_test(!AppCall(d, "uninvite", [&] { man.m_Args["gid"] = "0x" + gidHex.substr(2); }, false));
    verify_test(!AppCall(a, "uninvite", [&] { G(); man.m_Args["target"] = HexOf(d.m_Pk) + "0"; }, false));
    verify_test(AppCall(d, "uninvite", G, true));               // declines
    {
        man.m_pPKdf = d.m_pKdf;
        Args(man, m_cidChat, "user", "my_invites");
        verify_test(man.Call() && man.m_Last.find(gidHex) == std::string::npos);
    }
    verify_test(!AppCall(a, "update_group", [&] { G(); man.m_Args["gname"] = Hex("x"); man.m_Args["max_members"] = "2"; }, false)); // below members

    // bans
    verify_test(!AppCall(c, "remove", [&] { GT(b)(); man.m_Args["ban"] = "0"; }, false));  // member cannot remove admin
    verify_test(!AppCall(b, "remove", [&] { GT(a)(); man.m_Args["ban"] = "0"; }, false));  // admin cannot remove creator
    verify_test(AppCall(b, "remove", [&] { GT(c)(); man.m_Args["ban"] = "1"; }, true));
    verify_test(!AppCall(c, "leave", G, false));                // banned is not a member: no "leave to unban"
    verify_test(!AppCall(b, "invite", GT(c), false));           // cannot invite the banned
    {
        GroupKey gk;
        gk.m_Gid = gid;
        Group g;
        verify_test(ReadChat(gk, g) && g.m_Members == 2);
        UserKey uk;
        uk.m_Pk = c.m_Pk;
        Shaders::PwaChat::User u;
        (void) u;
    }
    verify_test(AppCall(b, "unban", GT(c), true));              // the admin's own ban
    verify_test(AppCall(a, "remove", [&] { GT(c)(); man.m_Args["ban"] = "1"; }, true)); // ban a non-member
    {
        BanKey bk;
        bk.m_Gid = gid;
        bk.m_Pk = c.m_Pk;
        Ban bn;
        verify_test(ReadChat(bk, bn) && bn.m_Role == Role::s_Creator && !memcmp(&bn.m_By, &a.m_Pk, sizeof(a.m_Pk)));
    }
    verify_test(!AppCall(b, "remove", [&] { GT(c)(); man.m_Args["ban"] = "1"; }, false)); // re-banning would make it the admin's ban
    verify_test(!AppCall(b, "unban", GT(c), false));            // the creator's ban: only the creator lifts it
    verify_test(AppCall(a, "unban", GT(c), true));
    verify_test(!AppCall(a, "remove", [&] { GT(c)(); man.m_Args["ban"] = "0"; }, false)); // removing a non-member needs ban=1

    // the creator role moves only by offer + accept
    verify_test(!AppCall(a, "offer_creator", GT(c), false));    // not a member
    verify_test(AppCall(a, "offer_creator", GT(b), true));
    verify_test(!AppCall(c, "accept_creator", G, false));       // not offered to carol
    verify_test(!AppCall(a, "leave", G, false));                // the creator cannot just leave
    verify_test(AppCall(b, "accept_creator", G, true));
    {
        GroupKey gk;
        gk.m_Gid = gid;
        Group g;
        verify_test(ReadChat(gk, g) && !memcmp(&g.m_Creator, &b.m_Pk, sizeof(b.m_Pk)));
        MemberKey mk;
        mk.m_Gid = gid;
        mk.m_Pk = a.m_Pk;
        Member m;
        verify_test(ReadChat(mk, m) && m.m_Role == Role::s_Admin);
        OfferKey ok;
        ok.m_Gid = gid;
        verify_test(!HasChat(ok));
    }
    verify_test(!AppCall(b, "accept_creator", G, false));       // offer used up
    verify_test(!AppCall(b, "delete_group", G, false));         // not empty
    verify_test(AppCall(a, "leave", G, true));
    verify_test(AppCall(b, "delete_group", G, true));
    verify_test(!AppCall(c, "join", G, false));                 // gone
    {
        // the same id cannot come back (tombstone)
        Method::CreateGroup cg;
        memset(&cg, 0, sizeof(cg));
        cg.m_Pk = a.m_Pk;
        cg.m_Nonce = 7;
        SetText(cg.m_Name.m_sz, "again");
        cg.m_MaxMembers = 3;
        verify_test(!RunT(cg));
    }

    // an open group: anyone with a name joins
    std::string gidOpen;
    verify_test(AppCall(c, "create_group", [&] { man.m_Args["nonce"] = "1"; man.m_Args["gname"] = Hex("open"); man.m_Args["max_members"] = "500"; man.m_Args["open"] = "1"; }, true));
    gidOpen = man.Get("gid");
    auto GO = [&] { man.m_Args["gid"] = gidOpen; };
    verify_test(AppCall(a, "join", GO, true));
    verify_test(AppCall(b, "join", GO, true));
    verify_test(AppCall(c, "update_group", [&] { GO(); man.m_Args["gname"] = Hex("open \xE2\x9C\x93"); man.m_Args["max_members"] = "400"; man.m_Args["open"] = "1"; }, true));
    verify_test(!AppCall(a, "update_group", [&] { GO(); man.m_Args["gname"] = Hex("mine"); man.m_Args["max_members"] = "400"; man.m_Args["open"] = "1"; }, false)); // not an admin
    {
        Wallet g2;
        g2.Init(m_cidChat, 12);
        verify_test(Register(g2, "gina", "", true));
        verify_test(AppCall(g2, "join", GO, true));
        // offer goes to gina, then gina is removed: the offer must go with her
        verify_test(AppCall(c, "offer_creator", [&] { GO(); man.set_ArgBlob("target", Blob(&g2.m_Pk, sizeof(g2.m_Pk))); }, true));
        verify_test(AppCall(c, "remove", [&] { GO(); man.set_ArgBlob("target", Blob(&g2.m_Pk, sizeof(g2.m_Pk))); man.m_Args["ban"] = "0"; }, true));
        OfferKey ok;
        auto v = from_hex(gidOpen);
        memcpy(&ok.m_Gid, v.data(), 32);
        verify_test(!HasChat(ok));
        verify_test(AppCall(g2, "join", GO, true));             // open group, not banned: back in
        verify_test(!AppCall(g2, "accept_creator", GO, false)); // but the old offer is gone
        // the costliest paths: the member holding the offer leaves; the member holding the offer is banned
        auto OfferTo = [&](const Wallet& w) { return [&, pw = &w] { GO(); man.set_ArgBlob("target", Blob(&pw->m_Pk, sizeof(pw->m_Pk))); }; };
        verify_test(AppCall(c, "offer_creator", OfferTo(g2), true));
        verify_test(AppCall(g2, "leave", GO, true));
        verify_test(!HasChat(ok));
        verify_test(AppCall(g2, "join", GO, true));
        verify_test(AppCall(c, "offer_creator", OfferTo(g2), true));
        verify_test(AppCall(c, "remove", [&] { OfferTo(g2)(); man.m_Args["ban"] = "1"; }, true));
        verify_test(!HasChat(ok));
        verify_test(AppCall(c, "unban", OfferTo(g2), true));

        // an invite outliving its group is shown, flagged, and its holder can clear it
        std::string gidTmp;
        verify_test(AppCall(g2, "create_group", [&] { man.m_Args["nonce"] = "99"; man.m_Args["gname"] = Hex("tmp"); man.m_Args["max_members"] = "5"; }, true));
        gidTmp = man.Get("gid");
        verify_test(AppCall(g2, "invite", [&] { man.m_Args["gid"] = gidTmp; man.set_ArgBlob("target", Blob(&d.m_Pk, sizeof(d.m_Pk))); }, true));
        verify_test(AppCall(g2, "delete_group", [&] { man.m_Args["gid"] = gidTmp; }, true));
        man.m_pPKdf = d.m_pKdf;
        Args(man, m_cidChat, "user", "my_invites");
        verify_test(man.Call() && man.m_Last.find(gidTmp) != std::string::npos && man.m_Last.find("\"deleted\": 1") != std::string::npos);
        verify_test(AppCall(d, "uninvite", [&] { man.m_Args["gid"] = gidTmp; }, true));
        Args(man, m_cidChat, "user", "my_invites");
        verify_test(man.Call() && man.m_Last.find(gidTmp) == std::string::npos);
    }
    {
        Wallet x;
        x.Init(m_cidChat, 9);
        Method::Join j;
        memset(&j, 0, sizeof(j));
        j.m_Pk = x.m_Pk;
        auto v = from_hex(gidOpen);
        memcpy(&j.m_Gid, v.data(), 32);
        verify_test(!RunT(j));                                  // a key with no name
    }

    // my_groups / view_group
    {
        man.m_pPKdf = a.m_pKdf;
        Args(man, m_cidChat, "user", "my_groups");
        verify_test(man.Call() && man.m_Last.find(gidOpen) != std::string::npos && man.m_Last.find(gidHex) == std::string::npos);
        Args(man, m_cidChat, "user", "view_group");
        GO();
        verify_test(man.Call() && man.m_Last.find("carol") != std::string::npos && man.m_Last.find("alice") != std::string::npos);
        Args(man, m_cidChat, "user", "list_groups");
        verify_test(man.Call() && man.m_Last.find(gidOpen) != std::string::npos && man.m_Last.find(gidHex) == std::string::npos);
    }

    // a released name passes nothing on
    verify_test(AppCall(b, "release", nullptr, true));
    {
        NameKey nk;
        SetText(nk.m_Name.m_sz, "bob");
        verify_test(!HasChat(nk));
        OwnerKey ok;
        ok.m_Pk = b.m_Pk;
        verify_test(!HasChat(ok));
        AddrKey ak;
        b.ToAddr(ak.m_Addr);
        verify_test(!HasChat(ak));
    }
    {
        Wallet f;
        f.Init(m_cidChat, 7);
        verify_test(Register(f, "bob", "new bob", true));
        MemberKey mk;
        auto v = from_hex(gidOpen);
        memcpy(&mk.m_Gid, v.data(), 32);
        mk.m_Pk = f.m_Pk;
        verify_test(!HasChat(mk));                              // the new bob is in no group
        mk.m_Pk = b.m_Pk;
        verify_test(HasChat(mk));                               // the old key keeps its own membership
        verify_test(AppCall(b, "leave", GO, true));             // and can still leave
    }

    // groups per user
    {
        for (uint32_t i = 0; i < s_GroupsPerUserMax - 1; i++) // a is in 1 group already
        {
            bool ok = AppCall(a, "create_group", [&] { man.m_Args["nonce"] = std::to_string(1000 + i); man.m_Args["gname"] = Hex("g"); man.m_Args["max_members"] = "2"; }, true);
            if (!ok) { verify_test(ok); break; }
        }
        verify_test(!AppCall(a, "create_group", [&] { man.m_Args["nonce"] = "5000"; man.m_Args["gname"] = Hex("g"); man.m_Args["max_members"] = "2"; }, false));
        verify_test(!AppCall(a, "join", [&] { man.m_Args["gid"] = gidOpen; }, false)); // already member anyway
    }

    // -------------------------------------------------- owner
    {
        man.m_pPKdf = pOwnerKdf;
        man.m_Args.clear();
        man.m_Args["role"] = "manager";
        man.m_Args["action"] = "set_fee";
        SetCid(man, m_cidChat);
        man.m_Args["fee_lp"] = std::to_string(feeLp * 2);
        verify_test(man.Call() && !man.HasError());
        auto vec = man.m_InvokeData.m_vec;
        verify_test(vec.size() == 1);
        Wallet own;
        own.m_pKdf = pOwnerKdf;
        verify_test(Exec(*this, man, own, true));
        verify_test(m_LastSigs.size() == 1 && !memcmp(&m_LastSigs[0], &pkOwner, sizeof(pkOwner)));

        // anyone can send the call, but only the owner's signature makes it valid: the contract asks for it
        Method::SetFee sf;
        sf.m_FeeLp = feeLp;
        verify_test(RunT(sf));
        verify_test(m_LastSigs.size() == 1 && !memcmp(&m_LastSigs[0], &pkOwner, sizeof(pkOwner)));
        sf.m_FeeLp = s_FeeMax + 1;
        verify_test(!RunT(sf));

        Method::SetOwner so;
        memset(&so, 0, sizeof(so));
        memset(&so.m_Owner.m_X, 0xff, sizeof(so.m_Owner.m_X));
        verify_test(!RunT(so));                                 // not a point
        so.m_Owner = pkOwner;
        verify_test(!RunT(so));                                 // to itself
        uint8_t dummy = 0;
        verify_test(!Run(m_cidChat, Method::AcceptOwner::s_iMethod, Blob(&dummy, 0))); // nothing offered

        // the owner role moves by offer + accept: a mistyped key changes nothing
        Key::IKdf::Ptr pOwnerKdf2;
        ECC::SetRandom(pOwnerKdf2);
        Shaders::PubKey pkOwner2;
        man.m_pPKdf = pOwnerKdf2;
        man.m_Args.clear();
        man.m_Args["role"] = "manager";
        man.m_Args["action"] = "owner_key";
        verify_test(man.Call());
        {
            auto v = from_hex(man.Get("owner"));
            verify_test(v.size() == sizeof(pkOwner2));
            memcpy(&pkOwner2, v.data(), sizeof(pkOwner2));
        }
        auto OwnerApp = [&](Key::IKdf::Ptr pKdf, const char* szAction, std::function<void()> fArgs, bool bExpect) {
            man.m_pPKdf = pKdf;
            man.m_Args.clear();
            man.m_Args["role"] = "manager";
            man.m_Args["action"] = szAction;
            SetCid(man, m_cidChat);
            if (fArgs) fArgs();
            if (!man.Call() || man.HasError())
                return false;
            Wallet w;
            w.m_pKdf = pKdf;
            return Exec(*this, man, w, bExpect);
        };
        verify_test(OwnerApp(pOwnerKdf, "set_owner", [&] { man.set_ArgBlob("owner", Blob(&pkOwner2, sizeof(pkOwner2))); }, true));
        verify_test(m_LastSigs.size() == 1 && !memcmp(&m_LastSigs[0], &pkOwner, sizeof(pkOwner)));
        {
            State st;
            uint8_t k = Tags::s_State;
            verify_test(ReadChat(k, st) && !memcmp(&st.m_Owner, &pkOwner, sizeof(pkOwner)) && !memcmp(&st.m_NextOwner, &pkOwner2, sizeof(pkOwner2)));
        }
        verify_test(!OwnerApp(pOwnerKdf, "accept_owner", nullptr, false)); // not offered to the old owner
        verify_test(OwnerApp(pOwnerKdf2, "accept_owner", nullptr, true));
        verify_test(m_LastSigs.size() == 1 && !memcmp(&m_LastSigs[0], &pkOwner2, sizeof(pkOwner2)));
        {
            State st;
            uint8_t k = Tags::s_State;
            verify_test(ReadChat(k, st) && !memcmp(&st.m_Owner, &pkOwner2, sizeof(pkOwner2)) && Shaders::_POD_(st.m_NextOwner).IsZero());
        }
        verify_test(!Run(m_cidChat, Method::AcceptOwner::s_iMethod, Blob(&dummy, 0))); // used up
        // the new owner signs from now on; an offer can be withdrawn (zero)
        so.m_Owner = a.m_Pk;
        verify_test(RunT(so));
        verify_test(m_LastSigs.size() == 1 && !memcmp(&m_LastSigs[0], &pkOwner2, sizeof(pkOwner2)));
        memset(&so, 0, sizeof(so));
        verify_test(RunT(so));
        verify_test(!Run(m_cidChat, Method::AcceptOwner::s_iMethod, Blob(&dummy, 0))); // withdrawn
    }

    // nothing gets the LP out: no method unlocks it, and the destructor refuses
    {
        AmountSigned l = Locked(m_cidChat, 60);
        uint8_t dummy = 0;
        verify_test(!Run(m_cidChat, 1, Blob(&dummy, 0)));
        for (uint32_t i = 20; i < 30; i++)
            verify_test(!Run(m_cidChat, i, Blob(&dummy, 0)));
        verify_test(Locked(m_cidChat, 60) == l);
        std::cout << "LP locked for good: " << l << std::endl;
    }

    // -------------------------------------------------- invariants over the whole state
    {
        std::map<std::string, uint32_t> members, groupsOf;
        std::set<std::string> memberPairs, myGroupPairs, invitePairs, myInvitePairs;
        std::map<std::string, Group> groups;
        uint32_t nNames = 0, nOwners = 0, nAddrs = 0, nSkel = 0;
        for (const auto& x : m_Vars)
        {
            Blob k = x.ToBlob();
            if (k.n <= ContractID::nBytes + 1 || memcmp(k.p, m_cidChat.m_pData, 32))
                continue;
            auto p = reinterpret_cast<const uint8_t*>(k.p) + 32;
            if (p[0] != VarKey::Tag::Internal)
                continue;
            uint8_t tag = p[1];
            const uint8_t* body = p + 2;
            switch (tag)
            {
            case Tags::s_Name: nNames++; break;
            case Tags::s_Owner: nOwners++; break;
            case Tags::s_Addr: nAddrs++; break;
            case Tags::s_Skeleton: nSkel++; break;
            case Tags::s_Group:
                {
                    Group g;
                    verify_test(x.m_Data.size() == sizeof(g));
                    memcpy(&g, x.m_Data.data(), sizeof(g));
                    groups[to_hex(body, 32)] = g;
                }
                break;
            case Tags::s_Member:
                members[to_hex(body, 32)]++;
                groupsOf[to_hex(body + 32, sizeof(Shaders::PubKey))]++;
                memberPairs.insert(to_hex(body + 32, sizeof(Shaders::PubKey)) + to_hex(body, 32));
                break;
            case Tags::s_MyGroup:
                myGroupPairs.insert(to_hex(body, sizeof(Shaders::PubKey) + 32));
                break;
            case Tags::s_Invite:
                invitePairs.insert(to_hex(body + 32, sizeof(Shaders::PubKey)) + to_hex(body, 32));
                break;
            case Tags::s_MyInvite:
                myInvitePairs.insert(to_hex(body, sizeof(Shaders::PubKey) + 32));
                break;
            }
        }
        verify_test(nNames == nOwners && nNames == nAddrs && nNames == nSkel);
        // the key-first indexes hold exactly the memberships and invites
        verify_test(memberPairs == myGroupPairs);
        verify_test(invitePairs == myInvitePairs);
        std::cout << "index: " << myGroupPairs.size() << " memberships, " << myInvitePairs.size() << " invites" << std::endl;
        for (auto& [g, grp] : groups)
            verify_test(grp.m_Members == members[g]);
        for (auto& [g, n] : members)
            if (n)
                verify_test(groups.count(g) && !groups[g].m_Deleted);
        for (const auto& x : m_Vars)
        {
            Blob k = x.ToBlob();
            if (k.n <= ContractID::nBytes + 1 || memcmp(k.p, m_cidChat.m_pData, 32))
                continue;
            auto p = reinterpret_cast<const uint8_t*>(k.p) + 32;
            if (p[0] != VarKey::Tag::Internal || p[1] != Tags::s_User)
                continue;
            Shaders::PwaChat::User u;
            memcpy(&u, x.m_Data.data(), sizeof(u));
            verify_test(u.m_Groups == groupsOf[to_hex(p + 2, sizeof(Shaders::PubKey))]);
        }
        std::cout << "state: " << nNames << " names, " << groups.size() << " groups" << std::endl;
    }

    std::cout << std::endl << "charge (units), measured max vs declared:" << std::endl;
    for (auto& [s, v] : m_MaxCharge)
        std::cout << "  " << s << ": " << v << " / " << m_Declared[s] << std::endl;
}

} // namespace beam::bvm2

thread_local const beam::Rules* beam::Rules::s_pInstance = nullptr;

int main(int argc, char* argv[])
{
    using namespace beam;
    using namespace beam::bvm2;

    if (argc > 1)
        g_szDir = argv[1];

    Rules r;
    Rules::Scope scopeRules(r);

    try
    {
        ECC::PseudoRandomGenerator prg;
        ECC::PseudoRandomGenerator::Scope scope(&prg);

        Proc proc;
        proc.m_LogCalls = false;
        proc.m_LogExc = false;
        proc.TestAll();
    }
    catch (const std::exception& ex)
    {
        printf("Expression: %s\n", ex.what());
        g_TestsFailed++;
    }

    printf("%d checks, %d failed\n", g_Checks, g_TestsFailed);
    return g_TestsFailed ? -1 : 0;
}
