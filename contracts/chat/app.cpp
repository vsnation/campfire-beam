// Beam PWA chat: the app shader the wallet runs to read the directory and build calls.
//
// Text arguments that may hold any character (display names, group names) are passed as hex so a comma or
// '=' cannot break the argument string. Names are [a-z0-9_] and passed as text.
#include "common.h"
#include "app_common_impl.h"
#include "amm/contract.h"
#include "contract.h"

using namespace PwaChat;

namespace
{
    // BEAM's DEX on mainnet, and the pool whose LP token pays the fee.
    const ContractID s_AmmCid = {
        0x72,0x9f,0xe0,0x98,0xd9,0xfd,0x2b,0x57,0x70,0x5d,0xb1,0xa0,0x5a,0x74,0x10,0x3d,
        0xd4,0xb8,0x91,0xf5,0x35,0xae,0xf2,0xae,0x69,0xb4,0x7b,0xcf,0xde,0xef,0x9c,0xbf };
    const AssetID s_AidBeam = 0;
    const AssetID s_AidNph = 47;
    const uint8_t s_PoolKind = 2; // 1% fee

    // BVM charge each call declares (units; the fee is 10 groth a unit, at least 0.01 BEAM). Measured with
    // the native test harness (test/chat_test.cpp) and given headroom.
    const uint32_t s_ChargeRegister = 280000;
    const uint32_t s_ChargeUpdateProfile = 195000;
    const uint32_t s_ChargeRelease = 160000;
    const uint32_t s_ChargeCreateGroup = 180000;
    const uint32_t s_ChargeUpdateGroup = 140000;
    const uint32_t s_ChargeInvite = 135000;
    const uint32_t s_ChargeUninvite = 90000;
    const uint32_t s_ChargeJoin = 250000;
    const uint32_t s_ChargeLeave = 215000;
    const uint32_t s_ChargeRemove = 270000;
    const uint32_t s_ChargeUnban = 90000;
    const uint32_t s_ChargeSetRole = 90000;
    const uint32_t s_ChargeOffer = 95000;
    const uint32_t s_ChargeAccept = 200000;
    const uint32_t s_ChargeDelete = 205000;
    const uint32_t s_ChargeOwner = 100000;
    const uint32_t s_ChargeCtor = 100000;

#pragma pack (push, 1)
    // The key a wallet uses here: Env::DerivePk over these bytes. sign_message with the same bytes as
    // key_material signs with the same key, which is how chat messages are signed.
    struct UserKeyMaterial
    {
        char m_sz[13]; // "pwa-chat.user", no terminator
        ContractID m_Cid;
    };
    struct OwnerKeyMaterial
    {
        char m_sz[14]; // "pwa-chat.owner"
    };
#pragma pack (pop)

    void OnError(const char* sz) { Env::DocAddText("error", sz); }

    void UserMaterial(UserKeyMaterial& km, const ContractID& cid)
    {
        Env::Memcpy(km.m_sz, "pwa-chat.user", sizeof(km.m_sz));
        km.m_Cid = cid;
    }

    void DeriveUserPk(PubKey& pk, const ContractID& cid)
    {
        UserKeyMaterial km;
        UserMaterial(km, cid);
        Env::DerivePk(pk, &km, sizeof(km));
    }

    void OwnerMaterial(OwnerKeyMaterial& km) { Env::Memcpy(km.m_sz, "pwa-chat.owner", sizeof(km.m_sz)); }

    // The byte length of a hex argument: 0 when absent or empty, -1 when it is not plain hex of whole bytes.
    // (The host's DocGetBlob reports half the digits rounded down, and parses only as many as asked: an odd
    // digit count, or one digit too many, would otherwise pass with the last digit dropped.)
    int32_t HexBytes(const char* szName)
    {
        char sz[3];
        uint32_t t = Env::DocGetText(szName, sz, sizeof(sz)); // with the terminator
        if (t <= 1)
            return 0;
        uint32_t n = t - 1;
        if (n & 1)
            return -1;
        if (sz[0] == '0' && (sz[1] == 'x' || sz[1] == 'X'))
            return -1;
        return (int32_t) (n / 2);
    }

    // exactly n bytes of hex, every digit parsed
    bool GetHexExact(const char* szName, void* p, uint32_t n)
    {
        if (HexBytes(szName) != (int32_t) n)
            return false;
        return Env::DocGetBlob(szName, p, n) == n;
    }

    // a hex argument into a fixed zero-padded text field; false when absent-but-required, too long or not hex
    template <uint32_t n>
    bool GetHexText(const char* szName, char (&out)[n], bool bRequired)
    {
        Env::Memset(out, 0, n);
        int32_t len = HexBytes(szName);
        if (len < 0)
            return false;
        if (!len)
            return !bRequired;
        if ((uint32_t) len > n)
            return false;
        return GetHexExact(szName, out, (uint32_t) len);
    }

    bool GetName(const char* szName, NameText& t)
    {
        Env::Memset(&t, 0, sizeof(t));
        char buf[s_NameMax + 2];
        Env::Memset(buf, 0, sizeof(buf));
        uint32_t n = Env::DocGetText(szName, buf, sizeof(buf)); // includes the terminator
        if (!n || n > s_NameMax + 1)
            return false;
        Env::Memcpy(t.m_sz, buf, n - 1);
        return IsValidName(t);
    }

    int HexDigit(char c)
    {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
    }

    // An SBBS address as the wallet API prints it: hex of the 40-byte WalletID with its leading zero DIGITS
    // dropped (EncodeToHex / SkipLeadingZeroes), so often an odd number of digits. Read as the wallet's own
    // from_hex reads it: right-aligned, every character a hex digit, nothing cut.
    bool GetAddr(const char* szName, Addr& a)
    {
        Env::Memset(&a, 0, sizeof(a));
        char sz[sizeof(Addr) * 2 + 2];
        uint32_t t = Env::DocGetText(szName, sz, sizeof(sz)); // with the terminator
        if (t <= 1 || t > sizeof(Addr) * 2 + 1)
            return false;
        uint32_t n = t - 1;
        for (uint32_t i = 0; i < n; i++)
        {
            int d = HexDigit(sz[n - 1 - i]); // from the last digit
            if (d < 0)
                return false;
            uint8_t& b = a.m_p[sizeof(Addr) - 1 - i / 2];
            b |= (i & 1) ? (uint8_t) (d << 4) : (uint8_t) d;
        }
        return IsValidAddrShape(a);
    }

    // as the wallet prints it, so the text compares equal to the wallet's own
    void AddAddr(const char* sz, const Addr& a)
    {
        static const char s_Hex[] = "0123456789abcdef";
        char buf[sizeof(Addr) * 2 + 1];
        for (uint32_t i = 0; i < sizeof(Addr); i++)
        {
            buf[2 * i] = s_Hex[a.m_p[i] >> 4];
            buf[2 * i + 1] = s_Hex[a.m_p[i] & 15];
        }
        buf[sizeof(buf) - 1] = 0;
        uint32_t k = 0;
        while (k + 1 < sizeof(buf) - 1 && buf[k] == '0') k++; // leave at least one digit
        Env::DocAddText(sz, buf + k);
    }

    template <uint32_t n>
    void AddText(const char* sz, const char (&t)[n])
    {
        char buf[n + 1];
        Env::Memcpy(buf, t, n);
        buf[n] = 0;
        Env::DocAddText(sz, buf);
    }

    template <typename TKey, typename TVal>
    bool ReadVar(const ContractID& cid, const TKey& k, TVal& v)
    {
        Env::Key_T<TKey> key;
        key.m_Prefix.m_Cid = cid;
        key.m_KeyInContract = k;
        return Env::VarReader::Read_T(key, v);
    }

    template <typename TKey>
    bool HasVar(const ContractID& cid, const TKey& k)
    {
        Env::Key_T<TKey> key;
        key.m_Prefix.m_Cid = cid;
        key.m_KeyInContract = k;
        Env::VarReader r(key, key);
        uint32_t nKey = 0, nVal = 0;
        return r.MoveNext(nullptr, nKey, nullptr, nVal, 0);
    }

    bool ReadState(const ContractID& cid, State& s)
    {
        uint8_t k = Tags::s_State;
        if (ReadVar(cid, k, s))
            return true;
        OnError("no such contract");
        return false;
    }

    bool NameOf(const ContractID& cid, const PubKey& pk, NameText& name)
    {
        OwnerKey ok;
        ok.m_Pk = pk;
        return ReadVar(cid, ok, name);
    }

    void AddProfile(const NameText& name, const Profile& p)
    {
        AddText("name", name.m_sz);
        Env::DocAddBlob_T("pk", p.m_Pk);
        AddAddr("addr", p.m_Addr);
        Env::DocAddNum("height", p.m_hRegistered);
        AddText("display", p.m_Display.m_sz);
    }

    void AddGroup(const HashValue& gid, const Group& g)
    {
        Env::DocAddBlob_T("gid", gid);
        AddText("name", g.m_Name.m_sz);
        Env::DocAddBlob_T("creator", g.m_Creator);
        Env::DocAddBlob_T("avatar", g.m_Avatar);
        Env::DocAddBlob_T("about", g.m_About);
        Env::DocAddNum("height", g.m_hCreated);
        Env::DocAddNum("max_members", g.m_MaxMembers);
        Env::DocAddNum("members", g.m_Members);
        Env::DocAddNum("open", (uint32_t) g.m_Open);
        Env::DocAddNum("deleted", (uint32_t) g.m_Deleted);
    }

    void AddMemberName(const ContractID& cid, const PubKey& pk, const char* szField = "name")
    {
        NameText name;
        if (NameOf(cid, pk, name))
            AddText(szField, name.m_sz);
    }

    // a call signed by this wallet's chat key
    void Call(const ContractID& cid, uint32_t iMethod, const void* pArgs, uint32_t nArgs, const FundsChange* pFc, uint32_t nFc,
        const char* szComment, uint32_t nCharge)
    {
        UserKeyMaterial km;
        UserMaterial(km, cid);
        SigRequest sig;
        sig.m_pID = &km;
        sig.m_nID = sizeof(km);
        Env::GenerateKernel(&cid, iMethod, pArgs, nArgs, pFc, nFc, &sig, 1, szComment, nCharge);
    }

    bool GetGid(HashValue& gid)
    {
        if (GetHexExact("gid", &gid, sizeof(gid)))
            return true;
        OnError("gid: 32 bytes hex");
        return false;
    }

    bool GetPk(const char* sz, PubKey& pk)
    {
        if (GetHexExact(sz, &pk, sizeof(pk)))
            return true;
        OnError("key: 33 bytes hex");
        return false;
    }

    // ------------------------------------------------------------------ the fee: BEAM -> BEAM/NPH liquidity

    struct LiquidityPlan
    {
        Amount m_NphBuy;      // NPH the trade buys
        Amount m_BeamTrade;   // BEAM the trade pays (fees included)
        Amount m_BeamAdd;     // BEAM added with the NPH
        Amount m_Lp;          // LP tokens the add mints, all locked by Register
        AssetID m_AidLp;
    };

    // Exactly what the DEX contract will compute, on the pool as it is now: buy NPH, then add it with the
    // matching BEAM, for at least feeLp LP tokens.
    bool PlanLiquidity(LiquidityPlan& plan, Amount feeLp)
    {
        Env::Key_T<Amm::Pool::Key> k;
        k.m_Prefix.m_Cid = s_AmmCid;
        k.m_KeyInContract.m_ID.m_Aid1 = s_AidBeam;
        k.m_KeyInContract.m_ID.m_Aid2 = s_AidNph;
        k.m_KeyInContract.m_ID.m_Fees.m_Kind = s_PoolKind;

        Amm::Pool pool;
        if (!Env::VarReader::Read_T(k, pool))
            return OnError("the BEAM/NPH pool was not found"), false;
        if (pool.m_aidCtl != s_LpAid)
            return OnError("the BEAM/NPH pool's LP token is not the expected one"), false;

        const Amm::Totals& t = pool.m_Totals;
        if (!t.m_Ctl || t.m_Tok1 <= 1 || t.m_Tok2 <= 1)
            return OnError("the BEAM/NPH pool is empty"), false;

        using MultiPrecision::Float;
        // first guess: the NPH share of feeLp, with a little room for the trade moving the price
        Amount nph = Amm::Totals::ToAmount(Float(feeLp) * Float(t.m_Tok2) / Float(t.m_Ctl));
        nph += nph / 100 + 2;

        for (uint32_t iter = 0; iter < 12; iter++)
        {
            if (nph >= t.m_Tok2 / 4)
                return OnError("the BEAM/NPH pool is too small for this fee"), false;

            // the trade: buy nph NPH, pay BEAM (aid order as the call gives it: buy 47, pay 0)
            Amm::Totals t2 = t;
            t2.Swap();
            Amm::TradeRes res;
            t2.Trade(res, nph, k.m_KeyInContract.m_ID.m_Fees);
            t2.Swap();
            Amount beamTrade = res.m_PayPool + res.m_DaoFee;

            // the add: nph NPH with the BEAM at the pool's new ratio
            Amm::Amounts d;
            d.m_Tok2 = nph;
            (Float(nph) * Float(t2.m_Tok1) / Float(t2.m_Tok2)).Round(d.m_Tok1);
            int cmp = t2.TestAdd(d);
            // walk the BEAM side until the DEX accepts the ratio
            for (uint32_t j = 0; cmp && j < 64; j++)
            {
                if (cmp > 0) d.m_Tok1--; else d.m_Tok1++;
                cmp = t2.TestAdd(d);
            }
            if (cmp)
                return OnError("could not match the pool's ratio"), false;

            Amm::Totals t3 = t2;
            Amount ctl0 = t3.m_Ctl;
            t3.Add(d);
            Amount lp = t3.m_Ctl - ctl0;

            if (lp >= feeLp)
            {
                plan.m_NphBuy = nph;
                plan.m_BeamTrade = beamTrade;
                plan.m_BeamAdd = d.m_Tok1;
                plan.m_Lp = lp;
                plan.m_AidLp = pool.m_aidCtl;
                return true;
            }

            // scale up by the shortfall
            Amount next = Amm::Totals::ToAmount(Float(nph) * Float(feeLp) / Float(lp ? lp : 1));
            nph = (next > nph) ? next + 1 : nph + 1;
        }
        return OnError("could not plan the liquidity"), false;
    }

    void GenerateLiquidity(const LiquidityPlan& plan)
    {
        {
            Amm::Method::Trade arg;
            arg.m_Pid.m_Aid1 = s_AidNph; // buy
            arg.m_Pid.m_Aid2 = s_AidBeam; // pay
            arg.m_Pid.m_Fees.m_Kind = s_PoolKind;
            arg.m_Buy1 = plan.m_NphBuy;

            FundsChange fc[2];
            fc[0].m_Aid = s_AidNph;
            fc[0].m_Amount = plan.m_NphBuy;
            fc[0].m_Consume = 0;
            fc[1].m_Aid = s_AidBeam;
            fc[1].m_Amount = plan.m_BeamTrade;
            fc[1].m_Consume = 1;
            Env::GenerateKernel(&s_AmmCid, arg.s_iMethod, &arg, sizeof(arg), fc, 2, nullptr, 0, "Amm trade", 0);
        }
        {
            Amm::Method::AddLiquidity arg;
            arg.m_Pid.m_Aid1 = s_AidBeam;
            arg.m_Pid.m_Aid2 = s_AidNph;
            arg.m_Pid.m_Fees.m_Kind = s_PoolKind;
            arg.m_Amounts.m_Tok1 = plan.m_BeamAdd;
            arg.m_Amounts.m_Tok2 = plan.m_NphBuy;

            FundsChange fc[3];
            fc[0].m_Aid = s_AidBeam;
            fc[0].m_Amount = plan.m_BeamAdd;
            fc[0].m_Consume = 1;
            fc[1].m_Aid = s_AidNph;
            fc[1].m_Amount = plan.m_NphBuy;
            fc[1].m_Consume = 1;
            fc[2].m_Aid = plan.m_AidLp;
            fc[2].m_Amount = plan.m_Lp;
            fc[2].m_Consume = 0;
            Env::GenerateKernel(&s_AmmCid, arg.s_iMethod, &arg, sizeof(arg), fc, 3, nullptr, 0, "Amm add", 0);
        }
    }

    void AddPlan(const LiquidityPlan& plan)
    {
        Env::DocGroup gr("fee");
        Env::DocAddNum("nph_buy", plan.m_NphBuy);
        Env::DocAddNum("beam_trade", plan.m_BeamTrade);
        Env::DocAddNum("beam_add", plan.m_BeamAdd);
        Env::DocAddNum("beam_total", plan.m_BeamTrade + plan.m_BeamAdd);
        Env::DocAddNum("lp", plan.m_Lp);
        Env::DocAddNum("lp_aid", plan.m_AidLp);
    }
}

// ---------------------------------------------------------------------- scheme

BEAM_EXPORT void Method_0()
{
    Env::DocGroup root("");
    Env::DocGroup gr("roles");
    {
        Env::DocGroup grRole("manager");
        { Env::DocGroup g("deploy"); Env::DocAddText("fee_lp", "Amount"); Env::DocAddText("owner", "PubKey"); }
        { Env::DocGroup g("owner_key"); }
        { Env::DocGroup g("set_fee"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("fee_lp", "Amount"); }
        { Env::DocGroup g("set_owner"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("owner", "PubKey"); }
        { Env::DocGroup g("accept_owner"); Env::DocAddText("cid", "ContractID"); }
        { Env::DocGroup g("view_params"); Env::DocAddText("cid", "ContractID"); }
    }
    {
        Env::DocGroup grRole("user");
        { Env::DocGroup g("me"); Env::DocAddText("cid", "ContractID"); }
        { Env::DocGroup g("view_name"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("name", "string"); }
        { Env::DocGroup g("view_names"); Env::DocAddText("cid", "ContractID"); }
        { Env::DocGroup g("whois_pk"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("pk", "PubKey"); }
        { Env::DocGroup g("whois_addr"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("addr", "hex"); }
        { Env::DocGroup g("register"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("name", "string"); Env::DocAddText("display", "hex"); Env::DocAddText("addr", "hex"); Env::DocAddText("predict", "uint32_t"); }
        { Env::DocGroup g("update_profile"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("display", "hex"); Env::DocAddText("addr", "hex"); }
        { Env::DocGroup g("release"); Env::DocAddText("cid", "ContractID"); }
        { Env::DocGroup g("list_groups"); Env::DocAddText("cid", "ContractID"); }
        { Env::DocGroup g("view_group"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("gid", "hex"); }
        { Env::DocGroup g("my_groups"); Env::DocAddText("cid", "ContractID"); }
        { Env::DocGroup g("my_invites"); Env::DocAddText("cid", "ContractID"); }
        { Env::DocGroup g("create_group"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("nonce", "uint64_t"); Env::DocAddText("gname", "hex"); Env::DocAddText("avatar", "hex"); Env::DocAddText("about", "hex"); Env::DocAddText("max_members", "uint32_t"); Env::DocAddText("open", "uint32_t"); }
        { Env::DocGroup g("update_group"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("gid", "hex"); Env::DocAddText("gname", "hex"); Env::DocAddText("avatar", "hex"); Env::DocAddText("about", "hex"); Env::DocAddText("max_members", "uint32_t"); Env::DocAddText("open", "uint32_t"); }
        { Env::DocGroup g("invite"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("gid", "hex"); Env::DocAddText("target", "PubKey"); }
        { Env::DocGroup g("uninvite"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("gid", "hex"); Env::DocAddText("target", "PubKey"); }
        { Env::DocGroup g("join"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("gid", "hex"); }
        { Env::DocGroup g("leave"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("gid", "hex"); }
        { Env::DocGroup g("remove"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("gid", "hex"); Env::DocAddText("target", "PubKey"); Env::DocAddText("ban", "uint32_t"); }
        { Env::DocGroup g("unban"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("gid", "hex"); Env::DocAddText("target", "PubKey"); }
        { Env::DocGroup g("set_role"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("gid", "hex"); Env::DocAddText("target", "PubKey"); Env::DocAddText("new_role", "uint32_t"); }
        { Env::DocGroup g("offer_creator"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("gid", "hex"); Env::DocAddText("target", "PubKey"); }
        { Env::DocGroup g("accept_creator"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("gid", "hex"); }
        { Env::DocGroup g("delete_group"); Env::DocAddText("cid", "ContractID"); Env::DocAddText("gid", "hex"); }
    }
}

// ---------------------------------------------------------------------- manager

static void OnDeploy()
{
    Amount fee = 0;
    Env::DocGet("fee_lp", fee);
    if (fee < s_FeeMin || fee > s_FeeMax)
        return OnError("fee_lp out of range");

    // owner: the key another wallet's owner_key reported (so a funded wallet can deploy for an owner that holds
    // nothing yet); without it, this wallet's own owner key
    Method::Ctor arg;
    if (HexBytes("owner"))
    {
        if (!GetPk("owner", arg.m_Owner))
            return;
    }
    else
    {
        OwnerKeyMaterial km;
        OwnerMaterial(km);
        Env::DerivePk(arg.m_Owner, &km, sizeof(km));
    }
    arg.m_FeeLp = fee;
    Env::GenerateKernel(nullptr, 0, &arg, sizeof(arg), nullptr, 0, nullptr, 0, "Beam PWA chat: deploy", s_ChargeCtor);
}

static void OnOwnerKey()
{
    PubKey pk;
    OwnerKeyMaterial km;
    OwnerMaterial(km);
    Env::DerivePk(pk, &km, sizeof(km));
    Env::DocAddBlob_T("owner", pk);
}

static void OwnerCall(const ContractID& cid, uint32_t iMethod, const void* pArgs, uint32_t nArgs, const char* sz)
{
    OwnerKeyMaterial km;
    OwnerMaterial(km);
    SigRequest sig;
    sig.m_pID = &km;
    sig.m_nID = sizeof(km);
    Env::GenerateKernel(&cid, iMethod, pArgs, nArgs, nullptr, 0, &sig, 1, sz, s_ChargeOwner);
}

static void OnSetFee(const ContractID& cid)
{
    Method::SetFee arg;
    Env::DocGet("fee_lp", arg.m_FeeLp);
    if (arg.m_FeeLp < s_FeeMin || arg.m_FeeLp > s_FeeMax)
        return OnError("fee_lp out of range");
    OwnerCall(cid, arg.s_iMethod, &arg, sizeof(arg), "Beam PWA chat: set fee");
}

// Offers the owner role to `owner` (all zeros: withdraws the offer). The new key takes it with accept_owner.
static void OnSetOwner(const ContractID& cid)
{
    Method::SetOwner arg;
    if (!GetPk("owner", arg.m_Owner))
        return;
    OwnerCall(cid, arg.s_iMethod, &arg, sizeof(arg), "Beam PWA chat: offer owner");
}

static void OnAcceptOwner(const ContractID& cid)
{
    State s;
    if (!ReadState(cid, s))
        return;
    PubKey pk;
    OwnerKeyMaterial km;
    OwnerMaterial(km);
    Env::DerivePk(pk, &km, sizeof(km));
    if (_POD_(s.m_NextOwner) != pk)
        return OnError("the owner role is not offered to this wallet");
    Method::AcceptOwner arg;
    OwnerCall(cid, arg.s_iMethod, &arg, sizeof(arg), "Beam PWA chat: accept owner");
}

static void OnViewParams(const ContractID& cid)
{
    State s;
    if (!ReadState(cid, s))
        return;
    Env::DocGroup gr("params");
    Env::DocAddBlob_T("owner", s.m_Owner);
    if (!_POD_(s.m_NextOwner).IsZero())
        Env::DocAddBlob_T("next_owner", s.m_NextOwner);
    Env::DocAddNum("fee_lp", s.m_FeeLp);
    Env::DocAddNum("lp_aid", s_LpAid);
}

// ---------------------------------------------------------------------- names

static void OnMe(const ContractID& cid)
{
    PubKey pk;
    DeriveUserPk(pk, cid);
    Env::DocAddBlob_T("pk", pk);
    {
        UserKeyMaterial km;
        UserMaterial(km, cid);
        Env::DocAddBlob("key_material", &km, sizeof(km));
    }
    NameText name;
    if (NameOf(cid, pk, name))
    {
        NameKey nk;
        nk.m_Name = name;
        Profile p;
        if (ReadVar(cid, nk, p))
        {
            Env::DocGroup gr("profile");
            AddProfile(name, p);
        }
    }
    UserKey uk;
    uk.m_Pk = pk;
    User u;
    Env::DocAddNum("groups", ReadVar(cid, uk, u) ? u.m_Groups : 0u);
}

static void OnViewName(const ContractID& cid)
{
    NameKey nk;
    if (!GetName("name", nk.m_Name))
        return OnError("name: 3-32 of a-z 0-9 _, starting with a letter");
    Profile p;
    if (!ReadVar(cid, nk, p))
    {
        SkeletonKey sk;
        Skeleton(sk.m_Skeleton, nk.m_Name);
        PubKey pkLook;
        Env::DocAddNum("taken", (uint32_t) 0);
        Env::DocAddNum("lookalike", (uint32_t) (ReadVar(cid, sk, pkLook) ? 1 : 0));
        return;
    }
    Env::DocAddNum("taken", (uint32_t) 1);
    Env::DocGroup gr("profile");
    AddProfile(nk.m_Name, p);
}

static void OnViewNames(const ContractID& cid)
{
    Env::Key_T<NameKey> k0, k1;
    k0.m_Prefix.m_Cid = cid;
    k1.m_Prefix.m_Cid = cid;
    Env::Memset(&k0.m_KeyInContract.m_Name, 0, sizeof(NameText));
    Env::Memset(&k1.m_KeyInContract.m_Name, 0xff, sizeof(NameText));

    Env::DocArray arr("names");
    Env::VarReader r(k0, k1);
    Env::Key_T<NameKey> key;
    Profile p;
    while (r.MoveNext_T(key, p))
    {
        Env::DocGroup gr("");
        AddProfile(key.m_KeyInContract.m_Name, p);
    }
}

static void WhoisPk(const ContractID& cid, const PubKey& pk)
{
    NameKey nk;
    if (!NameOf(cid, pk, nk.m_Name))
        return Env::DocAddNum("found", (uint32_t) 0);
    Profile p;
    if (!ReadVar(cid, nk, p))
        return Env::DocAddNum("found", (uint32_t) 0);
    Env::DocAddNum("found", (uint32_t) 1);
    Env::DocGroup gr("profile");
    AddProfile(nk.m_Name, p);
}

static void OnWhoisPk(const ContractID& cid)
{
    PubKey pk;
    if (GetPk("pk", pk))
        WhoisPk(cid, pk);
}

static void OnWhoisAddr(const ContractID& cid)
{
    AddrKey ak;
    if (!GetAddr("addr", ak.m_Addr))
        return OnError("addr: an SBBS address");
    PubKey pk;
    if (!ReadVar(cid, ak, pk))
        return Env::DocAddNum("found", (uint32_t) 0);
    WhoisPk(cid, pk);
}

static void OnRegister(const ContractID& cid)
{
    Method::Register arg;
    if (!GetName("name", arg.m_Name))
        return OnError("name: 3-32 of a-z 0-9 _, starting with a letter, no __, not ending in _");
    if (!GetHexText("display", arg.m_Display.m_sz, false) || !IsValidText(arg.m_Display.m_sz, false))
        return OnError("display name: up to 64 bytes of printable UTF-8");
    if (!GetAddr("addr", arg.m_Addr))
        return OnError("addr: an SBBS address");
    uint32_t bPredict = 0;
    Env::DocGet("predict", bPredict);

    // Deliberately not the DEX app's dependent ("HFTX") context: a dependent call is rebuilt by the wallet
    // after approval whenever the pool moves. Here the amounts approved are the amounts sent; if someone
    // trades first, the whole transaction fails and nothing moves.

    State s;
    if (!ReadState(cid, s))
        return;

    DeriveUserPk(arg.m_Pk, cid);

    OwnerKey ok;
    ok.m_Pk = arg.m_Pk;
    if (HasVar(cid, ok))
        return OnError("this wallet already has a name");

    NameKey nk;
    nk.m_Name = arg.m_Name;
    if (HasVar(cid, nk))
        return OnError("name taken");

    SkeletonKey sk;
    Skeleton(sk.m_Skeleton, arg.m_Name);
    if (HasVar(cid, sk))
        return OnError("name too close to one that exists");

    AddrKey ak;
    ak.m_Addr = arg.m_Addr;
    if (HasVar(cid, ak))
        return OnError("address already used by a name");

    LiquidityPlan plan;
    if (!PlanLiquidity(plan, s.m_FeeLp))
        return;
    arg.m_Lp = plan.m_Lp;

    AddPlan(plan);
    Env::DocAddNum("fee_lp", s.m_FeeLp);
    Env::DocAddBlob_T("pk", arg.m_Pk);
    if (bPredict)
        return;

    GenerateLiquidity(plan);

    FundsChange fc;
    fc.m_Aid = s_LpAid;
    fc.m_Amount = plan.m_Lp;
    fc.m_Consume = 1;
    Call(cid, arg.s_iMethod, &arg, sizeof(arg), &fc, 1, "Beam PWA chat: register", s_ChargeRegister);
}

static void OnUpdateProfile(const ContractID& cid)
{
    Method::UpdateProfile arg;
    DeriveUserPk(arg.m_Pk, cid);
    if (!GetHexText("display", arg.m_Display.m_sz, false) || !IsValidText(arg.m_Display.m_sz, false))
        return OnError("display name: up to 64 bytes of printable UTF-8");

    NameKey nk;
    if (!NameOf(cid, arg.m_Pk, nk.m_Name))
        return OnError("this wallet has no name");
    Profile p;
    if (!ReadVar(cid, nk, p))
        return OnError("this wallet has no name");

    char szAddr0[2];
    if (Env::DocGetText("addr", szAddr0, sizeof(szAddr0)) > 1)
    {
        if (!GetAddr("addr", arg.m_Addr))
            return OnError("addr: an SBBS address");
        if (_POD_(arg.m_Addr) != p.m_Addr)
        {
            AddrKey ak;
            ak.m_Addr = arg.m_Addr;
            if (HasVar(cid, ak))
                return OnError("address already used by a name");
        }
    }
    else
        arg.m_Addr = p.m_Addr;

    Call(cid, arg.s_iMethod, &arg, sizeof(arg), nullptr, 0, "Beam PWA chat: update profile", s_ChargeUpdateProfile);
}

static void OnRelease(const ContractID& cid)
{
    Method::Release arg;
    DeriveUserPk(arg.m_Pk, cid);
    NameText name;
    if (!NameOf(cid, arg.m_Pk, name))
        return OnError("this wallet has no name");
    Call(cid, arg.s_iMethod, &arg, sizeof(arg), nullptr, 0, "Beam PWA chat: release name", s_ChargeRelease);
}

// ---------------------------------------------------------------------- groups

static void OnListGroups(const ContractID& cid)
{
    Env::Key_T<GroupKey> k0, k1;
    k0.m_Prefix.m_Cid = cid;
    k1.m_Prefix.m_Cid = cid;
    Env::Memset(&k0.m_KeyInContract.m_Gid, 0, sizeof(HashValue));
    Env::Memset(&k1.m_KeyInContract.m_Gid, 0xff, sizeof(HashValue));

    Env::DocArray arr("groups");
    Env::VarReader r(k0, k1);
    Env::Key_T<GroupKey> key;
    Group g;
    while (r.MoveNext_T(key, g))
    {
        if (g.m_Deleted)
            continue;
        Env::DocGroup gr("");
        AddGroup(key.m_KeyInContract.m_Gid, g);
    }
}

static void OnViewGroup(const ContractID& cid)
{
    HashValue gid;
    if (!GetGid(gid))
        return;
    GroupKey gk;
    gk.m_Gid = gid;
    Group g;
    if (!ReadVar(cid, gk, g))
        return OnError("no such group");
    {
        Env::DocGroup gr("group");
        AddGroup(gid, g);
    }
    {
        OfferKey okey;
        okey.m_Gid = gid;
        PubKey pk;
        if (ReadVar(cid, okey, pk))
            Env::DocAddBlob_T("creator_offer", pk);
    }
    {
        Env::Key_T<MemberKey> k0, k1;
        k0.m_Prefix.m_Cid = cid;
        k1.m_Prefix.m_Cid = cid;
        k0.m_KeyInContract.m_Gid = gid;
        k1.m_KeyInContract.m_Gid = gid;
        Env::Memset(&k0.m_KeyInContract.m_Pk, 0, sizeof(PubKey));
        Env::Memset(&k1.m_KeyInContract.m_Pk, 0xff, sizeof(PubKey));
        Env::DocArray arr("members");
        Env::VarReader r(k0, k1);
        Env::Key_T<MemberKey> key;
        Member m;
        while (r.MoveNext_T(key, m))
        {
            Env::DocGroup gr("");
            Env::DocAddBlob_T("pk", key.m_KeyInContract.m_Pk);
            Env::DocAddNum("role", (uint32_t) m.m_Role);
            Env::DocAddNum("height", m.m_hJoined);
            AddMemberName(cid, key.m_KeyInContract.m_Pk);
        }
    }
    {
        Env::Key_T<BanKey> k0, k1;
        k0.m_Prefix.m_Cid = cid;
        k1.m_Prefix.m_Cid = cid;
        k0.m_KeyInContract.m_Gid = gid;
        k1.m_KeyInContract.m_Gid = gid;
        Env::Memset(&k0.m_KeyInContract.m_Pk, 0, sizeof(PubKey));
        Env::Memset(&k1.m_KeyInContract.m_Pk, 0xff, sizeof(PubKey));
        Env::DocArray arr("bans");
        Env::VarReader r(k0, k1);
        Env::Key_T<BanKey> key;
        Ban b;
        while (r.MoveNext_T(key, b))
        {
            Env::DocGroup gr("");
            Env::DocAddBlob_T("pk", key.m_KeyInContract.m_Pk);
            Env::DocAddBlob_T("by", b.m_By);
            Env::DocAddNum("by_role", (uint32_t) b.m_Role);
            Env::DocAddNum("height", b.m_h);
            AddMemberName(cid, key.m_KeyInContract.m_Pk);
        }
    }
    {
        Env::Key_T<InviteKey> k0, k1;
        k0.m_Prefix.m_Cid = cid;
        k1.m_Prefix.m_Cid = cid;
        k0.m_KeyInContract.m_Gid = gid;
        k1.m_KeyInContract.m_Gid = gid;
        Env::Memset(&k0.m_KeyInContract.m_Pk, 0, sizeof(PubKey));
        Env::Memset(&k1.m_KeyInContract.m_Pk, 0xff, sizeof(PubKey));
        Env::DocArray arr("invites");
        Env::VarReader r(k0, k1);
        Env::Key_T<InviteKey> key;
        Invite inv;
        while (r.MoveNext_T(key, inv))
        {
            Env::DocGroup gr("");
            Env::DocAddBlob_T("pk", key.m_KeyInContract.m_Pk);
            Env::DocAddBlob_T("by", inv.m_By);
            Env::DocAddNum("height", inv.m_h);
            AddMemberName(cid, key.m_KeyInContract.m_Pk);
        }
    }
}

// My groups (or invites), read from the key-first index: only this key's records, never the whole contract.
template <typename TIdx>
static void ListMine(const ContractID& cid, const PubKey& pk, const char* szArr, bool bInvites)
{
    Env::Key_T<TIdx> k0, k1;
    k0.m_Prefix.m_Cid = cid;
    k1.m_Prefix.m_Cid = cid;
    k0.m_KeyInContract.m_Pk = pk;
    k1.m_KeyInContract.m_Pk = pk;
    Env::Memset(&k0.m_KeyInContract.m_Gid, 0, sizeof(HashValue));
    Env::Memset(&k1.m_KeyInContract.m_Gid, 0xff, sizeof(HashValue));

    Env::DocArray arr(szArr);
    Env::VarReader r(k0, k1);
    Env::Key_T<TIdx> key;
    uint8_t v;
    while (r.MoveNext_T(key, v))
    {
        GroupKey gk;
        gk.m_Gid = key.m_KeyInContract.m_Gid;
        Group g;
        if (!ReadVar(cid, gk, g))
            continue;
        if (g.m_Deleted && !bInvites)
            continue;
        if (bInvites)
        {
            InviteKey ik;
            ik.m_Gid = gk.m_Gid;
            ik.m_Pk = pk;
            Invite inv;
            if (!ReadVar(cid, ik, inv))
                continue;
            Env::DocGroup gr("");
            AddGroup(gk.m_Gid, g);
            // an invite outliving its group: shown, so the person can clear it (uninvite needs no group)
            if (g.m_Deleted)
                Env::DocAddNum("deleted", 1u);
            Env::DocAddBlob_T("by", inv.m_By);
            AddMemberName(cid, inv.m_By, "by_name");
        }
        else
        {
            MemberKey mk;
            mk.m_Gid = gk.m_Gid;
            mk.m_Pk = pk;
            Member m;
            if (!ReadVar(cid, mk, m))
                continue;
            Env::DocGroup gr("");
            AddGroup(gk.m_Gid, g);
            Env::DocAddNum("role", (uint32_t) m.m_Role);
        }
    }
}

static void OnMyGroups(const ContractID& cid)
{
    PubKey pk;
    DeriveUserPk(pk, cid);
    ListMine<MyGroupKey>(cid, pk, "groups", false);
}

static void OnMyInvites(const ContractID& cid)
{
    PubKey pk;
    DeriveUserPk(pk, cid);
    ListMine<MyInviteKey>(cid, pk, "invites", true);
}

static bool GetGroupFields(GroupText& name, HashValue& avatar, HashValue& about, uint32_t& nMax, uint8_t& bOpen)
{
    if (!GetHexText("gname", name.m_sz, true) || !IsValidText(name.m_sz, true))
        return OnError("group name: 1-48 bytes of printable UTF-8"), false;
    Env::Memset(&avatar, 0, sizeof(avatar));
    Env::Memset(&about, 0, sizeof(about));
    if (HexBytes("avatar") && !GetHexExact("avatar", &avatar, sizeof(avatar)))
        return OnError("avatar: 32 bytes hex"), false;
    if (HexBytes("about") && !GetHexExact("about", &about, sizeof(about)))
        return OnError("about: 32 bytes hex"), false;
    nMax = 0;
    Env::DocGet("max_members", nMax);
    if (!nMax || nMax > s_GroupMembersMax)
        return OnError("max_members: 1-500"), false;
    uint32_t open = 0;
    Env::DocGet("open", open);
    if (open > 1)
        return OnError("open: 0 or 1"), false;
    bOpen = (uint8_t) open;
    return true;
}

static void OnCreateGroup(const ContractID& cid)
{
    Method::CreateGroup arg;
    DeriveUserPk(arg.m_Pk, cid);
    NameText name;
    if (!NameOf(cid, arg.m_Pk, name))
        return OnError("register a name first");
    arg.m_Nonce = 0;
    if (!Env::DocGet("nonce", arg.m_Nonce) || !arg.m_Nonce)
        return OnError("nonce: a random non-zero number");
    if (!GetGroupFields(arg.m_Name, arg.m_Avatar, arg.m_About, arg.m_MaxMembers, arg.m_Open))
        return;

    GroupKey gk;
    {
        HashProcessor::Sha256 hp;
        hp << "pwa-chat.group" << arg.m_Pk << arg.m_Nonce;
        hp >> gk.m_Gid;
    }
    if (HasVar(cid, gk))
        return OnError("pick another nonce");
    Env::DocAddBlob_T("gid", gk.m_Gid);
    Call(cid, arg.s_iMethod, &arg, sizeof(arg), nullptr, 0, "Beam PWA chat: create group", s_ChargeCreateGroup);
}

static void OnUpdateGroup(const ContractID& cid)
{
    Method::UpdateGroup arg;
    DeriveUserPk(arg.m_Pk, cid);
    if (!GetGid(arg.m_Gid))
        return;
    if (!GetGroupFields(arg.m_Name, arg.m_Avatar, arg.m_About, arg.m_MaxMembers, arg.m_Open))
        return;
    Call(cid, arg.s_iMethod, &arg, sizeof(arg), nullptr, 0, "Beam PWA chat: update group", s_ChargeUpdateGroup);
}

template <typename TArg>
static bool GroupTargetArgs(const ContractID& cid, TArg& arg)
{
    DeriveUserPk(arg.m_Pk, cid);
    return GetGid(arg.m_Gid) && GetPk("target", arg.m_Target);
}

static void OnInvite(const ContractID& cid)
{
    Method::Invite arg;
    if (!GroupTargetArgs(cid, arg))
        return;
    Call(cid, arg.s_iMethod, &arg, sizeof(arg), nullptr, 0, "Beam PWA chat: invite", s_ChargeInvite);
}

static void OnUninvite(const ContractID& cid)
{
    Method::Uninvite arg;
    DeriveUserPk(arg.m_Pk, cid);
    if (!GetGid(arg.m_Gid))
        return;
    if (HexBytes("target"))
    {
        if (!GetPk("target", arg.m_Target))
            return;
    }
    else
        arg.m_Target = arg.m_Pk; // decline my own invite
    Call(cid, arg.s_iMethod, &arg, sizeof(arg), nullptr, 0, "Beam PWA chat: uninvite", s_ChargeUninvite);
}

template <typename TArg>
static void SimpleGroupCall(const ContractID& cid, const char* sz, uint32_t nCharge)
{
    TArg arg;
    DeriveUserPk(arg.m_Pk, cid);
    if (!GetGid(arg.m_Gid))
        return;
    Call(cid, arg.s_iMethod, &arg, sizeof(arg), nullptr, 0, sz, nCharge);
}

static void OnRemove(const ContractID& cid)
{
    Method::Remove arg;
    if (!GroupTargetArgs(cid, arg))
        return;
    uint32_t ban = 0;
    Env::DocGet("ban", ban);
    if (ban > 1)
        return OnError("ban: 0 or 1");
    arg.m_Ban = (uint8_t) ban;
    Call(cid, arg.s_iMethod, &arg, sizeof(arg), nullptr, 0, ban ? "Beam PWA chat: ban" : "Beam PWA chat: remove", s_ChargeRemove);
}

static void OnUnban(const ContractID& cid)
{
    Method::Unban arg;
    if (!GroupTargetArgs(cid, arg))
        return;
    Call(cid, arg.s_iMethod, &arg, sizeof(arg), nullptr, 0, "Beam PWA chat: unban", s_ChargeUnban);
}

static void OnSetRole(const ContractID& cid)
{
    Method::SetRole arg;
    if (!GroupTargetArgs(cid, arg))
        return;
    uint32_t role = 0;
    Env::DocGet("new_role", role); // not "role": that one picks the shader role
    if (role > Role::s_Admin)
        return OnError("new_role: 0 member, 1 admin");
    arg.m_Role = (uint8_t) role;
    Call(cid, arg.s_iMethod, &arg, sizeof(arg), nullptr, 0, "Beam PWA chat: set role", s_ChargeSetRole);
}

static void OnOfferCreator(const ContractID& cid)
{
    Method::OfferCreator arg;
    DeriveUserPk(arg.m_Pk, cid);
    if (!GetGid(arg.m_Gid))
        return;
    if (HexBytes("target"))
    {
        if (!GetPk("target", arg.m_Target))
            return;
    }
    else
        Env::Memset(&arg.m_Target, 0, sizeof(arg.m_Target)); // withdraw the offer
    Call(cid, arg.s_iMethod, &arg, sizeof(arg), nullptr, 0, "Beam PWA chat: offer group", s_ChargeOffer);
}

// ---------------------------------------------------------------------- dispatch

BEAM_EXPORT void Method_1()
{
    Env::DocGroup root("");

    char szRole[0x10], szAction[0x20];
    if (!Env::DocGetText("role", szRole, sizeof(szRole)))
        return OnError("role not specified");
    if (!Env::DocGetText("action", szAction, sizeof(szAction)))
        return OnError("action not specified");

    if (!Env::Strcmp(szRole, "manager"))
    {
        if (!Env::Strcmp(szAction, "deploy")) return OnDeploy();
        if (!Env::Strcmp(szAction, "owner_key")) return OnOwnerKey();
    }

    ContractID cid;
    if (!GetHexExact("cid", &cid, sizeof(cid)))
        return OnError("cid: 32 bytes hex");

    if (!Env::Strcmp(szRole, "manager"))
    {
        if (!Env::Strcmp(szAction, "set_fee")) return OnSetFee(cid);
        if (!Env::Strcmp(szAction, "set_owner")) return OnSetOwner(cid);
        if (!Env::Strcmp(szAction, "accept_owner")) return OnAcceptOwner(cid);
        if (!Env::Strcmp(szAction, "view_params")) return OnViewParams(cid);
        return OnError("invalid action");
    }

    if (Env::Strcmp(szRole, "user"))
        return OnError("invalid role");

    if (!Env::Strcmp(szAction, "me")) return OnMe(cid);
    if (!Env::Strcmp(szAction, "view_params")) return OnViewParams(cid);
    if (!Env::Strcmp(szAction, "view_name")) return OnViewName(cid);
    if (!Env::Strcmp(szAction, "view_names")) return OnViewNames(cid);
    if (!Env::Strcmp(szAction, "whois_pk")) return OnWhoisPk(cid);
    if (!Env::Strcmp(szAction, "whois_addr")) return OnWhoisAddr(cid);
    if (!Env::Strcmp(szAction, "register")) return OnRegister(cid);
    if (!Env::Strcmp(szAction, "update_profile")) return OnUpdateProfile(cid);
    if (!Env::Strcmp(szAction, "release")) return OnRelease(cid);
    if (!Env::Strcmp(szAction, "list_groups")) return OnListGroups(cid);
    if (!Env::Strcmp(szAction, "view_group")) return OnViewGroup(cid);
    if (!Env::Strcmp(szAction, "my_groups")) return OnMyGroups(cid);
    if (!Env::Strcmp(szAction, "my_invites")) return OnMyInvites(cid);
    if (!Env::Strcmp(szAction, "create_group")) return OnCreateGroup(cid);
    if (!Env::Strcmp(szAction, "update_group")) return OnUpdateGroup(cid);
    if (!Env::Strcmp(szAction, "invite")) return OnInvite(cid);
    if (!Env::Strcmp(szAction, "uninvite")) return OnUninvite(cid);
    if (!Env::Strcmp(szAction, "join")) return SimpleGroupCall<Method::Join>(cid, "Beam PWA chat: join", s_ChargeJoin);
    if (!Env::Strcmp(szAction, "leave")) return SimpleGroupCall<Method::Leave>(cid, "Beam PWA chat: leave", s_ChargeLeave);
    if (!Env::Strcmp(szAction, "remove")) return OnRemove(cid);
    if (!Env::Strcmp(szAction, "unban")) return OnUnban(cid);
    if (!Env::Strcmp(szAction, "set_role")) return OnSetRole(cid);
    if (!Env::Strcmp(szAction, "offer_creator")) return OnOfferCreator(cid);
    if (!Env::Strcmp(szAction, "accept_creator")) return SimpleGroupCall<Method::AcceptCreator>(cid, "Beam PWA chat: accept group", s_ChargeAccept);
    if (!Env::Strcmp(szAction, "delete_group")) return SimpleGroupCall<Method::DeleteGroup>(cid, "Beam PWA chat: delete group", s_ChargeDelete);

    OnError("invalid action");
}
